#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { browserGate, launchBrowser, sleep } from './browser-runner.mjs';
import { getChromeCliVersion } from './lib/chrome.mjs';
import { assert, createGateRecorder, errorInfo, writeJsonReport } from './lib/gate-report.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TMP_ROOT = resolve(ROOT, 'target/.tmp-review/wasm-browser');
const SITE_ROOT = resolve(TMP_ROOT, 'site');
const REPORT_PATH = resolve(ROOT, 'target/.tmp-review/wasm-browser-report.json');
const WASM_PATH = resolve(ROOT, 'crates/fs01-wasm/pkg/fs01_wasm_bg.wasm');
const FIXTURE_PATH = resolve(ROOT, 'apps/web/test/browser/wasm-browser.html');
const CANONICAL_DIR = resolve(ROOT, 'crates/fs01-parity-cli/golden/canonical-v1');
const BOOTSTRAP_PATH = resolve(TMP_ROOT, 'cdp-bootstrap.html');

const report = {
  ok: false,
  startedAt: new Date().toISOString(),
  chromeBinary: null,
  wasm: null,
  browser: null,
  server: null,
  browserResult: null,
  canonical: null,
  lifecycle: null,
  memory: null,
  workerObjects: null,
  network: null,
  errors: [],
  fatal: null,
};
const gate = createGateRecorder({ logDetailOnPass: false, checks: report.errors });
const check = gate.record;
let browser = null;
let httpServer = null;

async function evaluateAsyncJson(expression) {
  const text = await browser.evaluate(`${expression}.then((value) => JSON.stringify(value))`);
  return JSON.parse(text);
}

async function waitForFixture() {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await browser.evaluate('Boolean(window.__wasmBrowserTest && window.__wasmBrowserTest.ready)').catch(() => false)) {
      return;
    }
    await sleep(100);
  }
  throw new Error('browser fixture did not become ready');
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function metricMap(result) {
  return Object.fromEntries(result.metrics.map((entry) => [entry.name, entry.value]));
}

async function objectCount(expression) {
  const prototype = await browser.send('Runtime.evaluate', {
    expression, returnByValue: false,
  });
  const prototypeObjectId = prototype.result?.objectId;
  if (!prototypeObjectId) return null;
  let objectsObjectId = null;
  try {
    const query = await browser.send('Runtime.queryObjects', { prototypeObjectId });
    objectsObjectId = query.objects?.objectId ?? null;
    if (!objectsObjectId) return null;
    const count = await browser.send('Runtime.callFunctionOn', {
      objectId: objectsObjectId,
      functionDeclaration: 'function () { return this.length; }',
      returnByValue: true,
    });
    return count.result?.value ?? null;
  } finally {
    if (objectsObjectId) await browser.send('Runtime.releaseObject', { objectId: objectsObjectId });
    await browser.send('Runtime.releaseObject', { objectId: prototypeObjectId });
  }
}

async function memorySnapshot(label) {
  await browser.send('HeapProfiler.collectGarbage');
  await sleep(150);
  await browser.send('HeapProfiler.collectGarbage');
  await sleep(150);
  const [performanceMetrics, dom, heap] = await Promise.all([
    browser.send('Performance.getMetrics'),
    browser.send('Memory.getDOMCounters'),
    browser.send('Runtime.getHeapUsage'),
  ]);
  const metrics = metricMap(performanceMetrics);
  const workerObjects = await objectCount('window.Worker.prototype');
  const wasmMemory = await evaluateAsyncJson('window.__wasmBrowserTest.measureMemory()');
  return {
    label,
    wasmLinearMemoryBytes: wasmMemory?.wasmLinearMemoryBytes ?? null,
    wasmLinearMemoryPages: wasmMemory?.wasmLinearMemoryPages ?? null,
    jsHeapUsedSize: metrics.JSHeapUsedSize ?? null,
    jsHeapTotalSize: metrics.JSHeapTotalSize ?? null,
    runtimeUsedSize: heap.usedSize ?? null,
    runtimeTotalSize: heap.totalSize ?? null,
    performanceMemoryUsedBytes: wasmMemory?.jsHeapUsedBytes ?? null,
    performanceMemoryTotalBytes: wasmMemory?.jsHeapTotalBytes ?? null,
    documents: dom.documents ?? null,
    nodes: dom.nodes ?? null,
    jsEventListeners: dom.jsEventListeners ?? null,
    workerObjects,
    wasmMemory,
  };
}

async function main(chromePath) {
  report.chromeBinary = chromePath;
  assert(existsSync(chromePath), `required Chrome is missing: ${chromePath}`);
  assert(existsSync(WASM_PATH), `real WASM package is missing: ${WASM_PATH}; run crates/fs01-wasm/build.sh build first`);
  assert(existsSync(FIXTURE_PATH), `browser fixture is missing: ${FIXTURE_PATH}`);
  const expectedTmp = resolve(ROOT, 'target/.tmp-review/wasm-browser');
  assert(TMP_ROOT === expectedTmp && TMP_ROOT.startsWith(resolve(ROOT, 'target/.tmp-review') + sep),
    'refusing to clean an unexpected output path');
  await rm(TMP_ROOT, { recursive: true, force: true });
  await mkdir(SITE_ROOT, { recursive: true });

  const wasmBytes = await readFile(WASM_PATH);
  report.wasm = {
    path: WASM_PATH,
    bytes: wasmBytes.byteLength,
    gzipBytes: gzipSync(wasmBytes).byteLength,
    sha256: createHash('sha256').update(wasmBytes).digest('hex'),
    builtBy: 'crates/fs01-wasm/build.sh build (required precondition)',
  };
  report.browser = getChromeCliVersion(chromePath);

  await build({
    root: resolve(ROOT, 'apps/web'),
    configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
    base: './',
    publicDir: false,
    build: {
      outDir: SITE_ROOT,
      emptyOutDir: true,
      sourcemap: true,
      rollupOptions: { input: FIXTURE_PATH },
    },
  });
  await mkdir(resolve(SITE_ROOT, 'wasm'), { recursive: true });
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'wasm/fs01_wasm_bg.wasm'));
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'fs01_wasm_bg.wasm'));
  await writeFile(resolve(SITE_ROOT, 'favicon.ico'), Buffer.alloc(0));
  await writeFile(BOOTSTRAP_PATH, '<!doctype html><script>window.FSApp={ready:true}</script>');

  httpServer = await startStaticServer(SITE_ROOT, {
    indexFile: 'test/browser/wasm-browser.html',
    cacheControl: 'no-store',
  });
  const serverOrigin = httpServer.origin;
  report.server = { origin: serverOrigin, coop: null, coep: null, closed: false };

  browser = await launchBrowser({
    chromePath,
    pagePath: BOOTSTRAP_PATH,
    timeoutMs: 300000,
    enableLog: true,
    autoAttachWorkers: true,
  });
  Object.assign(report.browser, await browser.send('Browser.getVersion'));
  await browser.send('Performance.enable');
  await browser.send('Page.navigate', { url: serverOrigin + '/' });
  await waitForFixture();
  const headers = await evaluateAsyncJson(`fetch('/').then(async (response) => ({
    status: response.status,
    coop: response.headers.get('cross-origin-opener-policy'),
    coep: response.headers.get('cross-origin-embedder-policy'),
    corp: response.headers.get('cross-origin-resource-policy'),
    isolated: crossOriginIsolated,
    sab: typeof SharedArrayBuffer !== 'undefined'
  }))`);
  report.server.headers = headers;
  check(
    'http/no-coop-coep-direct-wasm',
    headers.status === 200
      && headers.coop === null
      && headers.coep === null
      && headers.corp === null
      && headers.isolated === false,
    headers,
  );

  report.browserResult = await evaluateAsyncJson('window.__wasmBrowserTest.run()');
  for (const entry of report.browserResult.checks || []) {
    check(entry.name, entry.ok, entry.ok ? summarize(entry.detail) : entry.error);
  }

  const canonicalCasesBytes = await readFile(resolve(CANONICAL_DIR, 'cases.json'));
  const canonicalCases = JSON.parse(canonicalCasesBytes.toString('utf8'));
  const canonicalManifest = JSON.parse(await readFile(resolve(CANONICAL_DIR, 'manifest.json'), 'utf8'));
  const actualCasesSha = createHash('sha256').update(canonicalCasesBytes).digest('hex');
  check('canonical/cases-sha256', actualCasesSha === canonicalManifest.casesSha256, {
    actual: actualCasesSha,
    expected: canonicalManifest.casesSha256,
  });
  const manifestById = new Map(canonicalManifest.episodeCases.map((entry) => [entry.id, entry]));
  const coreCases = canonicalCases.episodeCases
    .filter((entry) => entry.core === true)
    .map((entry) => {
      const expected = manifestById.get(entry.id);
      assert(expected, `missing canonical manifest entry for ${entry.id}`);
      return {
        id: entry.id,
        request: entry.request,
        expectedSha256: expected.fs02Sha256,
        expectedByteLength: expected.fs02ByteLength,
      };
    });
  assert(coreCases.length >= 14, `canonical manifest must include at least 14 core episode cases, found ${coreCases.length}`);
  assert(
    coreCases.some((entry) => entry.id === 'c13_f1_benchmark_corner_kerb_rescue')
      && coreCases.some((entry) => entry.id === 'c14_custom_driver_dual_setup_corner'),
    'canonical coreCases must include c13_f1_benchmark_corner_kerb_rescue and c14_custom_driver_dual_setup_corner',
  );
  report.canonical = await evaluateAsyncJson(
    `window.__wasmBrowserTest.canonical(${JSON.stringify(coreCases)})`,
  );
  check(
    'canonical/direct-wasm-fs02-sha256-parity',
    report.canonical?.ok === true && report.canonical?.count === coreCases.length,
    {
      count: report.canonical?.count ?? 0,
      expectedCount: coreCases.length,
      mismatches: (report.canonical?.results || []).filter((item) => !item.ok),
    },
  );

  await browser.send('Page.navigate', { url: serverOrigin + '/?lifecycle' });
  await waitForFixture();

  const instrumentationWarmup = await memorySnapshot('memory-instrumentation-warmup');
  const warmup = await evaluateAsyncJson('window.__wasmBrowserTest.lifecycle(20)');
  await sleep(500);
  const before = await memorySnapshot('M20-after-warmup-before-40-cycles');
  const lifecycle = await evaluateAsyncJson('window.__wasmBrowserTest.lifecycle(40)');
  await sleep(500);
  const after = await memorySnapshot('M60-after-40-cycles-and-gc');
  const measuredCycles = lifecycle.cycles || 40;
  const requiredNumericKeys = [
    'wasmLinearMemoryBytes',
    'wasmLinearMemoryPages',
    'jsHeapUsedSize',
    'jsHeapTotalSize',
    'runtimeUsedSize',
    'runtimeTotalSize',
    'documents',
    'nodes',
    'jsEventListeners',
    'workerObjects',
  ];
  const allMemorySamplesNumeric = requiredNumericKeys.every(
    (key) => isFiniteNumber(before[key]) && isFiniteNumber(after[key]),
  ) && before.wasmLinearMemoryBytes > 0 && after.wasmLinearMemoryBytes > 0;
  const safeDiff = (a, b) => (isFiniteNumber(a) && isFiniteNumber(b) ? a - b : null);
  const delta = {
    wasmLinearMemoryBytes: safeDiff(after.wasmLinearMemoryBytes, before.wasmLinearMemoryBytes),
    wasmLinearMemoryPages: safeDiff(after.wasmLinearMemoryPages, before.wasmLinearMemoryPages),
    jsHeapUsedSize: safeDiff(after.jsHeapUsedSize, before.jsHeapUsedSize),
    runtimeUsedSize: safeDiff(after.runtimeUsedSize, before.runtimeUsedSize),
    performanceMemoryUsedBytes: safeDiff(after.performanceMemoryUsedBytes, before.performanceMemoryUsedBytes),
    documents: safeDiff(after.documents, before.documents),
    nodes: safeDiff(after.nodes, before.nodes),
    jsEventListeners: safeDiff(after.jsEventListeners, before.jsEventListeners),
    workerObjects: safeDiff(after.workerObjects, before.workerObjects),
  };
  const slopes = {
    wasmLinearBytesPerCycle: isFiniteNumber(delta.wasmLinearMemoryBytes)
      ? delta.wasmLinearMemoryBytes / measuredCycles
      : null,
    jsHeapBytesPerCycle: isFiniteNumber(delta.jsHeapUsedSize) ? delta.jsHeapUsedSize / measuredCycles : null,
    runtimeBytesPerCycle: isFiniteNumber(delta.runtimeUsedSize) ? delta.runtimeUsedSize / measuredCycles : null,
  };
  const runWorkers = report.browserResult?.workers || {};
  const canonicalWorkers = report.canonical?.workers || {};
  const warmupWorkers = warmup.workers || {};
  const workers = lifecycle.workers || {};
  const zeroWorkersCreated = runWorkers.created === 0
    && runWorkers.active === 0
    && canonicalWorkers.created === 0
    && canonicalWorkers.active === 0
    && warmupWorkers.created === 0
    && warmupWorkers.active === 0
    && workers.created === 0
    && workers.terminated === 0
    && workers.active === 0;
  const zeroWorkerObjects = before.workerObjects === 0 && after.workerObjects === 0;
  const boundedHeapGrowth = isFiniteNumber(delta.jsHeapUsedSize)
    && isFiniteNumber(delta.runtimeUsedSize)
    && isFiniteNumber(slopes.jsHeapBytesPerCycle)
    && isFiniteNumber(slopes.runtimeBytesPerCycle)
    && slopes.jsHeapBytesPerCycle < 512 && delta.jsHeapUsedSize <= 65536
    && slopes.runtimeBytesPerCycle < 512 && delta.runtimeUsedSize <= 65536;
  const zeroDomGrowth = isFiniteNumber(delta.documents)
    && isFiniteNumber(delta.nodes)
    && isFiniteNumber(delta.jsEventListeners)
    && delta.documents <= 0 && delta.nodes <= 0 && delta.jsEventListeners <= 0;
  const zeroWasmLinearMemoryGrowth = isFiniteNumber(delta.wasmLinearMemoryBytes)
    && isFiniteNumber(delta.wasmLinearMemoryPages)
    && delta.wasmLinearMemoryBytes === 0
    && delta.wasmLinearMemoryPages === 0
    && lifecycle.wasmLinearMemoryGrowthBytes === 0;
  report.workerObjects = isFiniteNumber(before.workerObjects) && isFiniteNumber(after.workerObjects)
    ? Math.max(before.workerObjects, after.workerObjects)
    : null;
  report.lifecycle = {
    warmup,
    measured: lifecycle,
    allMemorySamplesNumeric,
    zeroWorkersCreated,
    zeroWorkerObjects,
    zeroDomGrowth,
    zeroWasmLinearMemoryGrowth,
    boundedSlopeGate: {
      jsHeap: boundedHeapGrowth,
      wasmLinearMemory: zeroWasmLinearMemoryGrowth,
      slopes,
    },
  };
  report.memory = {
    instrumentationWarmup, before, after, delta, slopes,
    method: '20 warmup direct-WASM cycles (dynamic solve + mid-run cancel + FS01RPL6 roundtrip) + two CDP HeapProfiler.collectGarbage calls (M20), then 40 cycles + two GC calls (M60); direct wasm.memory.buffer.byteLength read.',
    lifecycleGate: 'Zero business Workers created/live; direct WASM linear memory zero byte/page growth (delta === 0 B across 40 rounds); M20->M60 JS heap slope < 512 B/cycle and <= 65536 B total delta.',
  };
  check('lifecycle/20-warmup-40-measured-cycles',
    warmup.cycles === 20
      && warmup.dynamicEpisodesSolved === 20
      && warmup.cancelledJobs === 20
      && warmup.replaysDecoded === 20
      && lifecycle.cycles === 40
      && lifecycle.exportedFrames === 40
      && lifecycle.dynamicEpisodesSolved === 40
      && lifecycle.cancelledJobs === 40
      && lifecycle.replaysDecoded === 40,
    {
      warmupCycles: warmup.cycles,
      cycles: lifecycle.cycles,
      dynamicEpisodesSolved: lifecycle.dynamicEpisodesSolved,
      cancelledJobs: lifecycle.cancelledJobs,
      replaysDecoded: lifecycle.replaysDecoded,
    });
  check('lifecycle/memory-samples-numeric', allMemorySamplesNumeric, {
    before: {
      wasmLinearMemoryBytes: before.wasmLinearMemoryBytes,
      wasmLinearMemoryPages: before.wasmLinearMemoryPages,
      jsHeapUsedSize: typeof before.jsHeapUsedSize,
      runtimeUsedSize: typeof before.runtimeUsedSize,
      performanceMemoryUsedBytes: typeof before.performanceMemoryUsedBytes,
      documents: typeof before.documents,
      nodes: typeof before.nodes,
      jsEventListeners: typeof before.jsEventListeners,
      workerObjects: typeof before.workerObjects,
    },
    after: {
      wasmLinearMemoryBytes: after.wasmLinearMemoryBytes,
      wasmLinearMemoryPages: after.wasmLinearMemoryPages,
      jsHeapUsedSize: typeof after.jsHeapUsedSize,
      runtimeUsedSize: typeof after.runtimeUsedSize,
      performanceMemoryUsedBytes: typeof after.performanceMemoryUsedBytes,
      documents: typeof after.documents,
      nodes: typeof after.nodes,
      jsEventListeners: typeof after.jsEventListeners,
      workerObjects: typeof after.workerObjects,
    },
  });
  check('lifecycle/zero-workers-created', zeroWorkersCreated, {
    run: runWorkers,
    canonical: canonicalWorkers,
    warmup: warmupWorkers,
    lifecycle: workers,
  });
  check('lifecycle/zero-worker-objects', zeroWorkerObjects, {
    beforeWorker: before.workerObjects,
    afterWorker: after.workerObjects,
  });
  check('lifecycle/zero-dom-listener-growth', zeroDomGrowth, delta);
  check('lifecycle/bounded-js-heap-slope', boundedHeapGrowth, { delta, slopes });
  check('lifecycle/zero-wasm-linear-memory-growth', zeroWasmLinearMemoryGrowth, {
    beforeBytes: before.wasmLinearMemoryBytes,
    afterBytes: after.wasmLinearMemoryBytes,
    deltaBytes: delta.wasmLinearMemoryBytes,
    beforePages: before.wasmLinearMemoryPages,
    afterPages: after.wasmLinearMemoryPages,
    deltaPages: delta.wasmLinearMemoryPages,
    slopeBytesPerCycle: slopes.wasmLinearBytesPerCycle,
  });

  const urls = [...browser.networkRequests];
  const wasmRequests = httpServer.serverRequests.filter((entry) => entry.path.includes('.wasm') && entry.status === 200)
    .map((entry) => serverOrigin + entry.path);
  const external = urls.filter((url) => !url.startsWith(serverOrigin) && !url.startsWith('file:')
    && !url.startsWith('blob:' + serverOrigin) && !url.startsWith('data:') && !url.startsWith('devtools:'));
  report.network = {
    requestCount: urls.length,
    wasmRequests,
    external,
    pageRequests: urls,
    serverRequests: httpServer.serverRequests,
    serverErrors: httpServer.serverErrors,
  };
  check('network/shared-wasm-module-no-refetch', wasmRequests.length >= 1 && wasmRequests.length <= 2, wasmRequests);
  check('network/no-external-assets', external.length === 0, external);
  check('browser/no-page-or-worker-errors', browser.pageErrors.length === 0
    && browser.consoleErrors.length === 0
    && browser.workerErrors.length === 0
    && browser.logErrors.length === 0
    && browser.networkErrors.length === 0
    && browser.httpErrors.length === 0
    && browser.serverErrors.length === 0
    && httpServer.serverErrors.length === 0
    && (report.browserResult.windowErrors || []).length === 0
    && (runWorkers.errors || []).length === 0
    && (canonicalWorkers.errors || []).length === 0
    && (warmupWorkers.errors || []).length === 0
    && (workers.errors || []).length === 0, {
    cdpPageErrors: browser.pageErrors,
    cdpConsoleErrors: browser.consoleErrors,
    cdpWorkerErrors: browser.workerErrors,
    cdpLogErrors: browser.logErrors,
    cdpNetworkErrors: browser.networkErrors,
    cdpHttpErrors: browser.httpErrors,
    cdpServerErrors: browser.serverErrors,
    httpServerErrors: httpServer.serverErrors,
    runWindowErrors: report.browserResult.windowErrors,
    runWorkerErrors: runWorkers.errors,
    canonicalWorkerErrors: canonicalWorkers.errors,
    warmupWorkerErrors: warmupWorkers.errors,
    lifecycleWorkerErrors: workers.errors,
  });
  check('browser/all-protocol-sections', report.browserResult.ok === true, null);
}

function summarize(detail) {
  if (!detail || typeof detail !== 'object') return detail ?? null;
  const summary = {};
  for (const key of [
    'requiredExports',
    'forbiddenAbsent',
    'inputHash',
    'steadySamples',
    'episodeSamples',
    'dynamicChunks',
    'terminationKind',
    'settlingTimeS',
    'replayBytes',
    'gzipReplayBytes',
    'selfTestsPassed',
    'midCancelled',
    'midChunks',
    'recoveredSamples',
    'rejectedCases',
    'recoveredAfterMalformed',
  ]) {
    if (key in detail) summary[key] = detail[key];
  }
  return summary;
}

const chromePath = browserGate('test-wasm-browser');

try {
  await main(chromePath);
} catch (error) {
  report.fatal = errorInfo(error);
  console.error('FATAL ' + JSON.stringify(report.fatal));
} finally {
  if (browser) {
    try { await browser.close(); } catch (error) { report.errors.push({ name: 'browser/close', ok: false, detail: errorInfo(error) }); }
  }
  if (httpServer) {
    try {
      await httpServer.close();
      if (report.server) report.server.closed = httpServer.isClosed();
    } catch (error) {
      report.errors.push({ name: 'http/close', ok: false, detail: errorInfo(error) });
    }
  }
  const serverClosed = Boolean(httpServer && httpServer.isClosed());
  report.serverClosed = serverClosed;
  report.finishedAt = new Date().toISOString();
  report.ok = !report.fatal && serverClosed && gate.allPassed()
    && report.browserResult?.ok === true
    && report.canonical?.ok === true
    && report.lifecycle?.warmup?.cycles === 20 && report.lifecycle?.measured?.cycles === 40;
  await writeJsonReport(REPORT_PATH, report, { trailingNewline: true });
  console.log(`REPORT ${REPORT_PATH}`);
  console.log(`HTTP_SERVER_CLOSED ${serverClosed}`);
  console.log(`RESULT ${report.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.ok ? 0 : 1;
}
