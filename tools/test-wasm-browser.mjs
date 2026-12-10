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
  const clientObjects = await objectCount('window.__wasmBrowserTest.clientPrototype');
  const userAgentMemory = await evaluateAsyncJson('window.__wasmBrowserTest.measureMemory()');
  return {
    label,
    jsHeapUsedSize: metrics.JSHeapUsedSize ?? null,
    jsHeapTotalSize: metrics.JSHeapTotalSize ?? null,
    runtimeUsedSize: heap.usedSize ?? null,
    runtimeTotalSize: heap.totalSize ?? null,
    documents: dom.documents ?? null,
    nodes: dom.nodes ?? null,
    jsEventListeners: dom.jsEventListeners ?? null,
    workerObjects,
    clientObjects,
    userAgentMemory,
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
  report.server = { origin: serverOrigin, coop: 'same-origin', coep: 'require-corp', closed: false };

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
    isolated: crossOriginIsolated,
    sab: typeof SharedArrayBuffer !== 'undefined'
  }))`);
  report.server.headers = headers;
  check('http/coop-coep-sab', headers.status === 200 && headers.coop === 'same-origin'
    && headers.coep === 'require-corp' && headers.isolated === true && headers.sab === true, headers);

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
  assert(coreCases.length > 0, 'canonical manifest must include at least one core episode case');
  report.canonical = await evaluateAsyncJson(
    `window.__wasmBrowserTest.canonical(${JSON.stringify(coreCases)})`,
  );
  check(
    'canonical/browser-worker-fs02-sha256-parity',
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
    'jsHeapUsedSize',
    'jsHeapTotalSize',
    'runtimeUsedSize',
    'runtimeTotalSize',
    'documents',
    'nodes',
    'jsEventListeners',
    'workerObjects',
    'clientObjects',
  ];
  const coreSamplesNumeric = requiredNumericKeys.every(
    (key) => isFiniteNumber(before[key]) && isFiniteNumber(after[key]),
  );
  const uaMemoryNumeric = before.userAgentMemory?.supported === true
    && after.userAgentMemory?.supported === true
    && isFiniteNumber(before.userAgentMemory?.bytes)
    && isFiniteNumber(after.userAgentMemory?.bytes);
  const allMemorySamplesNumeric = coreSamplesNumeric && uaMemoryNumeric;
  const safeDiff = (a, b) => (isFiniteNumber(a) && isFiniteNumber(b) ? a - b : null);
  const delta = {
    jsHeapUsedSize: safeDiff(after.jsHeapUsedSize, before.jsHeapUsedSize),
    runtimeUsedSize: safeDiff(after.runtimeUsedSize, before.runtimeUsedSize),
    documents: safeDiff(after.documents, before.documents),
    nodes: safeDiff(after.nodes, before.nodes),
    jsEventListeners: safeDiff(after.jsEventListeners, before.jsEventListeners),
    workerObjects: safeDiff(after.workerObjects, before.workerObjects),
    clientObjects: safeDiff(after.clientObjects, before.clientObjects),
    userAgentMemoryBytes: uaMemoryNumeric
      ? after.userAgentMemory.bytes - before.userAgentMemory.bytes : null,
  };
  const slopes = {
    jsHeapBytesPerCycle: isFiniteNumber(delta.jsHeapUsedSize) ? delta.jsHeapUsedSize / measuredCycles : null,
    runtimeBytesPerCycle: isFiniteNumber(delta.runtimeUsedSize) ? delta.runtimeUsedSize / measuredCycles : null,
    userAgentBytesPerCycle: isFiniteNumber(delta.userAgentMemoryBytes)
      ? delta.userAgentMemoryBytes / measuredCycles : null,
  };
  const workers = lifecycle.workers || {};
  const zeroResourceGrowth = workers.active === 0 && workers.created === workers.terminated;
  const zeroWorkerObjectGrowth = before.workerObjects === 0 && after.workerObjects === 0
    && before.clientObjects === 0 && after.clientObjects === 0;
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
  const boundedUaGrowth = uaMemoryNumeric
    && isFiniteNumber(delta.userAgentMemoryBytes)
    && isFiniteNumber(slopes.userAgentBytesPerCycle)
    && slopes.userAgentBytesPerCycle < 512 && delta.userAgentMemoryBytes <= 65536;
  report.lifecycle = {
    warmup, measured: lifecycle, allMemorySamplesNumeric, zeroResourceGrowth, zeroWorkerObjectGrowth, zeroDomGrowth,
    boundedSlopeGate: { jsHeap: boundedHeapGrowth, userAgentMemory: boundedUaGrowth, slopes },
  };
  report.memory = {
    instrumentationWarmup, before, after, delta, slopes,
    method: '20 warmup cycles + two CDP HeapProfiler.collectGarbage calls (M20), then 40 cycles + two GC calls (M60); ResourceTiming cleared.',
    lifecycleGate: 'Zero live Workers/wrappers/DOM/listeners; numeric heap/DOM/UA samples required; M20->M60 slope < 512 B/cycle and <= 65536 B total delta.',
  };
  check('lifecycle/20-warmup-40-measured-cycles',
    warmup.cycles === 20 && lifecycle.cycles === 40 && lifecycle.exportedFrames === 40,
    { warmupCycles: warmup.cycles, cycles: lifecycle.cycles, exportedFrames: lifecycle.exportedFrames });
  check('lifecycle/memory-samples-numeric', allMemorySamplesNumeric, {
    before: {
      jsHeapUsedSize: typeof before.jsHeapUsedSize,
      runtimeUsedSize: typeof before.runtimeUsedSize,
      documents: typeof before.documents,
      nodes: typeof before.nodes,
      jsEventListeners: typeof before.jsEventListeners,
      workerObjects: typeof before.workerObjects,
      clientObjects: typeof before.clientObjects,
      uaSupported: before.userAgentMemory?.supported ?? false,
      uaBytes: typeof before.userAgentMemory?.bytes,
    },
    after: {
      jsHeapUsedSize: typeof after.jsHeapUsedSize,
      runtimeUsedSize: typeof after.runtimeUsedSize,
      documents: typeof after.documents,
      nodes: typeof after.nodes,
      jsEventListeners: typeof after.jsEventListeners,
      workerObjects: typeof after.workerObjects,
      clientObjects: typeof after.clientObjects,
      uaSupported: after.userAgentMemory?.supported ?? false,
      uaBytes: typeof after.userAgentMemory?.bytes,
    },
  });
  check('lifecycle/zero-retained-workers', zeroResourceGrowth, workers);
  check('lifecycle/zero-worker-wrapper-growth', zeroWorkerObjectGrowth, {
    beforeWorker: before.workerObjects, afterWorker: after.workerObjects,
    beforeClient: before.clientObjects, afterClient: after.clientObjects,
  });
  check('lifecycle/zero-dom-listener-growth', zeroDomGrowth, delta);
  check('lifecycle/bounded-js-heap-slope', boundedHeapGrowth, { delta, slopes });
  check('lifecycle/bounded-ua-memory-when-supported', boundedUaGrowth, {
    supported: uaMemoryNumeric,
    deltaBytes: delta.userAgentMemoryBytes,
    slopeBytesPerCycle: slopes.userAgentBytesPerCycle,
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
    && (report.browserResult.workers?.errors || []).length === 0
    && (warmup.workers?.errors || []).length === 0
    && (lifecycle.workers?.errors || []).length === 0, {
    cdpPageErrors: browser.pageErrors,
    cdpConsoleErrors: browser.consoleErrors,
    cdpWorkerErrors: browser.workerErrors,
    cdpLogErrors: browser.logErrors,
    cdpNetworkErrors: browser.networkErrors,
    cdpHttpErrors: browser.httpErrors,
    cdpServerErrors: browser.serverErrors,
    httpServerErrors: httpServer.serverErrors,
    runWindowErrors: report.browserResult.windowErrors,
    runWorkerErrors: report.browserResult.workers?.errors,
    warmupWorkerErrors: warmup.workers?.errors,
    lifecycleWorkerErrors: lifecycle.workers?.errors,
  });
  check('browser/all-protocol-sections', report.browserResult.ok === true, null);
}

function summarize(detail) {
  if (!detail || typeof detail !== 'object') return detail ?? null;
  const summary = {};
  for (const key of [
    'episodeSamples',
    'terminationKind',
    'settlingTimeS',
    'replayBytes',
    'selfTestsPassed',
    'completedCount',
    'inputHash',
    'sharedDetached',
    'transferableDetached',
    'fallbackPreserved',
    'xferProgressChunks',
    'bitExact',
    'midCancelled',
    'midChunks',
    'queuedCancelled',
    'queuedChunks',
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
