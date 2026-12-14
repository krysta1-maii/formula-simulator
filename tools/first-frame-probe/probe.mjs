import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const OUT_DIR = join(REPO_ROOT, 'target', 'first-frame-probe', 'latest');
const EXE_SRC = join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release', 'fs01-desktop.exe');
const TMP_DIR = join(tmpdir(), 'fs01-first-frame-probe');
const EXE_TMP = join(TMP_DIR, 'fs01-first-frame-probe.exe');
const AGENT_SOURCE = readFileSync(join(HERE, 'agent.js'), 'utf8');
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
let RUN_COUNT = Number(process.env.FFP_RUNS || '2');
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg.startsWith('--runs=')) RUN_COUNT = Number(arg.slice('--runs='.length));
  else if (arg === '--runs' && process.argv[i + 1]) { RUN_COUNT = Number(process.argv[i + 1]); i += 1; }
}
RUN_COUNT = Math.max(1, Math.min(4, Number.isFinite(RUN_COUNT) ? RUN_COUNT : 2));
const SCREENCAST_OPTS = { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 };
const MAX_FRAMES = 400;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const el = (t0) => performance.now() - t0;
const errText = (error) => (error && error.stack) ? String(error.stack) : String(error);

const SUMMARY_EXPR = `(() => {
  const a = window.__ffpAgent;
  const fb = document.querySelector('.rig-stage-fallback');
  const rig = document.querySelector('#rigStagePane canvas');
  const marks = performance.getEntriesByType('mark').map((e) => ({ n: e.name, t: e.startTime }));
  return {
    at: performance.now(),
    epoch: performance.timeOrigin,
    href: location.href,
    readyState: document.readyState,
    visibility: document.visibilityState,
    agent: !!a,
    agentInjectedAt: a ? a.injectedAt : null,
    fallback: !!fb,
    fallbackSub: fb ? ((fb.querySelector('.rig-stage-fallback-sub') || {}).textContent || '').trim() : null,
    rigCanvas: rig ? { w: rig.width, h: rig.height, cw: rig.clientWidth, ch: rig.clientHeight } : null,
    canvases: Array.from(document.querySelectorAll('canvas')).map((c) => ({ id: c.id || null, cls: c.className || null, w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight })),
    marks: marks.filter((m) => m.n === 'fs01-shell-ready' || m.n === 'fs01-app-ready'),
    agentEvents: a ? a.events.slice(-6) : null,
    agentTimerGaps: a ? a.timerGaps.slice(-3) : null,
    agentRafGaps: a ? a.raf.gaps.slice(-3) : null,
    agentLongTasks: a ? a.longTasks.slice(-3) : null,
    agentErrors: a ? a.errors.slice(-2) : null
  };
})()`;

const FINAL_EXPR = `(() => {
  const a = window.__ffpAgent;
  const marks = performance.getEntriesByType('mark').map((e) => ({ name: e.name, startTime: e.startTime, entryType: e.entryType }));
  const resources = performance.getEntriesByType('resource').map((e) => ({ name: e.name, initiatorType: e.initiatorType, startTime: e.startTime, duration: e.duration, responseEnd: e.responseEnd, transferSize: e.transferSize || 0, encodedBodySize: e.encodedBodySize || 0, decodedBodySize: e.decodedBodySize || 0 }));
  const nav = performance.getEntriesByType('navigation')[0];
  const paints = performance.getEntriesByType('paint').map((e) => ({ name: e.name, startTime: e.startTime }));
  const fb = document.querySelector('.rig-stage-fallback');
  const rig = document.querySelector('#rigStagePane canvas');
  const storage = {};
  for (const key of ['fs01.v011.display-preferences', 'fs01.v011.ui-layout']) {
    try { storage[key] = localStorage.getItem(key) === null ? null : JSON.parse(localStorage.getItem(key)); } catch (e) { storage[key] = 'parse-error: ' + String(e); }
  }
  return {
    href: location.href,
    title: document.title,
    readyState: document.readyState,
    visibilityState: document.visibilityState,
    epoch: performance.timeOrigin,
    now: performance.now(),
    marks,
    paints,
    navigation: nav ? { type: nav.type, startTime: nav.startTime, fetchStart: nav.fetchStart, requestStart: nav.requestStart, responseStart: nav.responseStart, responseEnd: nav.responseEnd, domInteractive: nav.domInteractive, domContentLoadedEventStart: nav.domContentLoadedEventStart, domContentLoadedEventEnd: nav.domContentLoadedEventEnd, loadEventStart: nav.loadEventStart, loadEventEnd: nav.loadEventEnd, duration: nav.duration } : null,
    resources,
    fallback: !!fb,
    fallbackSub: fb ? ((fb.querySelector('.rig-stage-fallback-sub') || {}).textContent || '').trim() : null,
    rigCanvas: rig ? { w: rig.width, h: rig.height, cw: rig.clientWidth, ch: rig.clientHeight } : null,
    canvases: Array.from(document.querySelectorAll('canvas')).map((c) => ({ id: c.id || null, cls: c.className || null, w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight })),
    storage,
    localStorageKeys: Object.keys(localStorage),
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    dpr: devicePixelRatio,
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth },
    ua: navigator.userAgent,
    language: navigator.language,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory || null,
    agent: a ? { injectedAt: a.injectedAt, hrefAtInstall: a.hrefAtInstall, readyStateAtInstall: a.readyStateAtInstall, visibilityAtInstall: a.visibilityAtInstall, events: a.events, stateChanges: a.stateChanges, timerGaps: a.timerGaps, raf: a.raf, longTasks: a.longTasks, errors: a.errors, marksFromObserver: a.marksFromObserver, markObserverError: a.markObserverError || null, longTaskObserverError: a.longTaskObserverError || null, backendSubText: a.backendSubText || null } : null
  };
})()`;

const GPU_EXPR = `(async () => {
  const out = {};
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        const info = adapter.info || {};
        out.adapter = { vendor: info.vendor || null, architecture: info.architecture || null, device: info.device || null, description: info.description || null, isFallbackAdapter: adapter.isFallbackAdapter === undefined ? null : !!adapter.isFallbackAdapter, features: Array.from(adapter.features || []).slice(0, 40) };
      } else { out.adapter = null; }
      try { out.preferredCanvasFormat = navigator.gpu.getPreferredCanvasFormat(); } catch (e) { out.preferredCanvasFormatError = String(e); }
    } else { out.hasNavigatorGpu = false; }
  } catch (e) { out.webgpuError = String(e && e.stack || e); }
  try {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const gl = c.getContext('webgl2', { powerPreference: 'high-performance' });
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      out.webgl2 = { vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER), version: gl.getParameter(gl.VERSION), unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null, unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null };
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } else { out.webgl2 = null; }
  } catch (e) { out.webgl2Error = String(e && e.stack || e); }
  return out;
})()`;

const GFX_MODAL_EXPR = `(async () => {
  try {
    const btn = document.querySelector('#btnGfxModal');
    if (!btn) return { error: 'btnGfxModal not found' };
    btn.click();
    await new Promise((r) => setTimeout(r, 450));
    const text = (sel) => { const el = document.querySelector(sel); return el ? (el.textContent || '').trim() : null; };
    const result = { modalVisible: !!document.querySelector('#graphicsSettingsModal'), adapterName: text('.hw-gpu-name'), backendBadge: text('.hw-badge'), fps: text('#hwFps'), frameMs: text('#hwMs') };
    const close = document.querySelector('#btnCloseGfx');
    if (close) close.click();
    return result;
  } catch (e) { return { error: String(e && e.stack || e) }; }
})()`;

function fetchJson(url, timeoutMs = 1500) {
  return (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  })();
}

async function freePort() {
  return await new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      server.close(() => resolvePromise(port));
    });
  });
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(pending.method + ': ' + (message.error.message || JSON.stringify(message.error))));
        else pending.resolve(message.result);
        return;
      }
      if (message.method) {
        const handlers = this.listeners.get(message.method);
        if (!handlers) return;
        for (const handler of handlers) {
          try { handler(message.params || {}); } catch {}
        }
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
    ws.addEventListener('error', () => {
      this.emit('__socket_error', {});
    });
  }
  static connect(url, timeoutMs = 3000) {
    return new Promise((resolvePromise, rejectPromise) => {
      let ws;
      try { ws = new WebSocket(url); } catch (error) { rejectPromise(error); return; }
      const timer = setTimeout(() => { try { ws.close(); } catch {} rejectPromise(new Error('CDP websocket open timed out')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolvePromise(new CdpConnection(ws)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); rejectPromise(new Error('CDP websocket connection failed')); }, { once: true });
    });
  }
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }
  emit(method, params) {
    const handlers = this.listeners.get(method) || [];
    for (const handler of handlers) { try { handler(params); } catch {} }
  }
  send(method, params = {}, timeoutMs = 20000) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (this.closed) { rejectPromise(new Error('CDP connection is closed')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error('CDP command timed out: ' + method));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, method });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(error);
      }
    });
  }
  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

function tasklistImageNames() {
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    const names = [];
    for (const line of out.split(/\r?\n/)) {
      const match = line.match(/^"([^"]+)"/);
      if (match) names.push(match[1]);
    }
    return names;
  } catch { return []; }
}

function detectRunningApp() {
  const names = tasklistImageNames();
  return names.filter((name) => /^fs01-desktop\.exe$/i.test(name) || /^FS-01.*\.exe$/i.test(name));
}

async function waitForAppExit(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null) return;
  await Promise.race([new Promise((resolvePromise) => child.once('exit', resolvePromise)), sleep(timeoutMs)]);
}

async function killApp(child) {
  if (!child) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  await waitForAppExit(child, 5000);
  try { execFileSync('taskkill', ['/IM', 'fs01-first-frame-probe.exe', '/T', '/F'], { stdio: 'ignore' }); } catch {}
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
}

function buildSummary(run) {
  const lines = [];
  const t0Epoch = run.spawnEpochMs;
  const page = run.finalPage;
  lines.push('run ' + run.runIndex + ' · ' + run.outcome);
  lines.push('  webview: ' + (run.webviewVersion || 'unknown'));
  if (page) {
    lines.push('  page: ' + page.href + ' | readyState=' + page.readyState + ' | visibility=' + page.visibilityState);
    for (const mark of page.marks || []) {
      if (mark.name === 'fs01-shell-ready' || mark.name === 'fs01-app-ready') {
        lines.push('  mark ' + mark.name + ': page=' + Math.round(mark.startTime) + ' ms, spawn~' + Math.round(page.epoch + mark.startTime - t0Epoch) + ' ms');
      }
    }
  }
  if (run.marksSpawn) lines.push('  marks(spawn-relative): ' + JSON.stringify(run.marksSpawn));
  if (run.pollSummary) lines.push('  poll: ' + JSON.stringify(run.pollSummary));
  if (run.agentSummary) lines.push('  agent: ' + JSON.stringify(run.agentSummary));
  if (run.backendSummary) lines.push('  backend: ' + JSON.stringify(run.backendSummary));
  if (run.framesSummary) lines.push('  frames: ' + JSON.stringify(run.framesSummary));
  if (run.errors && run.errors.length) lines.push('  errors: ' + run.errors.slice(0, 5).join(' | '));
  return lines.join('\n');
}

function computeDerived(run) {
  const page = run.finalPage;
  if (!page) return;
  const marks = {};
  for (const mark of page.marks || []) {
    if (mark.name === 'fs01-shell-ready' || mark.name === 'fs01-app-ready') {
      marks[mark.name === 'fs01-shell-ready' ? 'shellReady' : 'appReady'] = { pageMs: Math.round(mark.startTime), spawnMs: Math.round(page.epoch + mark.startTime - run.spawnEpochMs), afterNavMs: Math.round(mark.startTime) };
    }
  }
  run.marksSpawn = marks;
  const agent = page.agent;
  if (agent) {
    const timerGaps = (agent.timerGaps || []).map((g) => ({ startMs: Math.round(g.from), endMs: Math.round(g.to), gapMs: Math.round(g.gap) }));
    const rafGaps = (agent.raf && agent.raf.gaps || []).map((g) => ({ startMs: Math.round(g.from), endMs: Math.round(g.to), gapMs: Math.round(g.gap) }));
    const longTasks = (agent.longTasks || []).map((t) => ({ startMs: Math.round(t.startTime), durationMs: Math.round(t.duration) }));
    const changes = agent.stateChanges || [];
    const fallbackOn = changes.find((s) => s.fallback === true);
    const fallbackOff = fallbackOn ? changes.find((s) => s.t >= fallbackOn.t && s.fallback === false) : null;
    const firstRigCanvas = changes.find((s) => s.rigCanvas && s.rigCanvas.w > 0);
    run.agentSummary = {
      timerGaps,
      rafGaps,
      longTasks,
      fallbackOnAtPageMs: fallbackOn ? Math.round(fallbackOn.t) : null,
      fallbackOffAtPageMs: fallbackOff ? Math.round(fallbackOff.t) : null,
      firstRigCanvasAtPageMs: firstRigCanvas ? Math.round(firstRigCanvas.t) : null,
      backendSubText: agent.backendSubText || null,
      stateChanges: changes.length,
      injectedAtPageMs: agent.injectedAt != null ? Math.round(agent.injectedAt) : null,
      hrefAtInstall: agent.hrefAtInstall || null,
      readyStateAtInstall: agent.readyStateAtInstall || null
    };
  }
  const polls = run.polls || [];
  const gaps = [];
  for (let i = 1; i < polls.length; i += 1) {
    const gap = polls[i].sentMs - polls[i - 1].recvMs;
    if (gap > 150) gaps.push({ fromMs: Math.round(polls[i - 1].recvMs), toMs: Math.round(polls[i].sentMs), gapMs: Math.round(gap) });
  }
  const slowPolls = polls.filter((p) => p.rttMs != null && p.rttMs > 500).map((p) => ({ sentMs: Math.round(p.sentMs), recvMs: Math.round(p.recvMs), rttMs: Math.round(p.rttMs) }));
  run.pollSummary = {
    count: polls.length,
    maxRttMs: polls.reduce((m, p) => Math.max(m, p.rttMs || 0), 0),
    slowPolls,
    serviceGaps: gaps,
    timeouts: polls.filter((p) => p.timeout).length
  };
  const screens = run.screenshots || [];
  run.backendSummary = {
    fallbackSub: page.fallbackSub || (agent && agent.backendSubText) || null,
    gfxModal: run.gfxModal || null,
    gpu: run.gpu || null,
    reducedMotion: page.reducedMotion,
    visibility: page.visibilityState
  };
}

async function runOnce(runIndex) {
  const runDir = join(OUT_DIR, 'run-' + runIndex);
  const framesDir = join(runDir, 'frames');
  mkdirSync(framesDir, { recursive: true });
  const t0 = performance.now();
  const spawnEpochMs = Date.now();
  const port = await freePort();
  const run = {
    runIndex,
    t0NodePerf: t0,
    spawnEpochMs,
    port,
    outcome: 'started',
    spawnMs: null,
    errors: [],
    events: [],
    navigations: [],
    loadEvents: [],
    consoleMessages: [],
    logEntries: [],
    exceptions: [],
    polls: [],
    screenshots: [],
    frames: [],
    agentInjectionMode: 'new-document',
    profiler: { active: false, errors: [], starts: [] },
    screencast: { received: 0, dropped: 0, errors: [], starts: [] },
    framesDir: relative(REPO_ROOT, framesDir),
    profilerFile: null,
    startedAt: new Date().toISOString()
  };
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port + ' --remote-allow-origins=*' };
  let child = null;
  let cdp = null;
  try {
    child = spawn(EXE_TMP, [], { env, stdio: 'ignore', windowsHide: false });
    run.pid = child.pid;
    child.on('exit', (code, signal) => { run.exit = { code, signal, atMs: Math.round(el(t0)) }; });
    run.spawnMs = Math.round(el(t0));
    let browserVersion = null;
    let target = null;
    let firstPageSeenMs = null;
    const connectDeadline = performance.now() + 15000;
    while (performance.now() < connectDeadline) {
      if (child.exitCode !== null) throw new Error('桌面端进程提前退出，exit=' + child.exitCode);
      try {
        if (!browserVersion) browserVersion = await fetchJson('http://127.0.0.1:' + port + '/json/version');
        const list = await fetchJson('http://127.0.0.1:' + port + '/json/list');
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) { target = page; firstPageSeenMs = el(t0); break; }
      } catch {}
      await sleep(10);
    }
    if (!target) throw new Error('等待 WebView2 调试目标超时');
    run.webviewVersion = browserVersion ? browserVersion.Browser : null;
    run.browserVersion = browserVersion;
    run.firstTargetSeenMs = Math.round(firstPageSeenMs);
    run.targetAtConnect = { type: target.type, url: target.url, title: target.title };
    let lastConnectError = null;
    for (let attempt = 0; attempt < 30 && !cdp; attempt += 1) {
      try {
        cdp = await CdpConnection.connect(target.webSocketDebuggerUrl, 3000);
      } catch (error) {
        lastConnectError = error;
        await sleep(50);
        try {
          const list = await fetchJson('http://127.0.0.1:' + port + '/json/list');
          const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) target = page;
        } catch {}
      }
    }
    if (!cdp) throw lastConnectError || new Error('CDP websocket 连接失败');
    run.connectMs = Math.round(el(t0));
    const rawSend = cdp.send.bind(cdp);
    cdp.send = (method, params = {}, timeoutMs = 20000) => rawSend(method, params, timeoutMs);
    const recordEvent = (type, extra) => {
      run.events.push(Object.assign({ ms: Math.round(el(t0)) }, { type }, extra || {}));
      if (run.events.length > 800) run.events.splice(0, 200);
    };
    cdp.on('Page.frameNavigated', (params) => {
      const frame = params.frame || {};
      if (!frame.parentId) {
        const entry = { ms: Math.round(el(t0)), url: frame.url || frame.urlFragment || null, loaderId: frame.loaderId || null };
        run.navigations.push(entry);
        recordEvent('frameNavigated', entry);
        if (entry.url && !entry.url.startsWith('about:')) {
          setTimeout(() => { void startProfiler('navigated'); void startScreencast('navigated'); }, 80);
        }
      }
    });
    cdp.on('Page.loadEventFired', () => {
      const entry = { ms: Math.round(el(t0)) };
      run.loadEvents.push(entry);
      recordEvent('loadEventFired', entry);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (run.consoleMessages.length >= 200) return;
      const args = (params.args || []).map((arg) => {
        if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value.slice(0, 500) : JSON.stringify(arg.value).slice(0, 500);
        return String(arg.description || arg.type || '').slice(0, 500);
      });
      run.consoleMessages.push({ ms: Math.round(el(t0)), type: params.type, text: args.join(' ') });
    });
    cdp.on('Log.entryAdded', (params) => {
      if (run.logEntries.length >= 200) return;
      const entry = params.entry || {};
      run.logEntries.push({ ms: Math.round(el(t0)), source: entry.source || null, level: entry.level || null, text: String(entry.text || '').slice(0, 1000), url: entry.url || null });
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      if (run.exceptions.length >= 100) return;
      const details = params.exceptionDetails || {};
      const exception = details.exception || {};
      run.exceptions.push({ ms: Math.round(el(t0)), text: String(details.text || ''), description: String(exception.description || '').slice(0, 1200), url: details.url || null, lineNumber: details.lineNumber ?? null });
    });
    cdp.on('Page.screencastFrame', (params) => {
      const receivedMs = el(t0);
      run.screencast.received += 1;
      const index = run.screencast.received - 1;
      if (run.frames.length < MAX_FRAMES && params.data) {
        const filename = String(index).padStart(4, '0') + '-' + String(Math.round(receivedMs)).padStart(6, '0') + 'ms.jpg';
        try {
          writeFileSync(join(framesDir, filename), Buffer.from(params.data, 'base64'));
          run.frames.push({ index, file: 'frames/' + filename, receivedMs: Math.round(receivedMs), metadataTimestamp: params.metadata ? (params.metadata.timestamp ?? null) : null });
        } catch (error) { run.errors.push('写 screencast 帧失败: ' + errText(error)); }
      } else {
        run.screencast.dropped += 1;
      }
      if (params.sessionId != null) {
        cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, 5000).catch(() => {});
      }
    });
    cdp.on('Inspector.targetCrashed', () => { run.crashedAtMs = Math.round(el(t0)); recordEvent('targetCrashed'); });

    async function startProfiler(reason) {
      if (run.profiler.active || run.profiler.starting) return;
      run.profiler.starting = true;
      try {
        await cdp.send('Profiler.enable', {}, 5000);
        await cdp.send('Profiler.setSamplingInterval', { interval: 500 }, 5000);
        await cdp.send('Profiler.start', {}, 5000);
        run.profiler.active = true;
        run.profiler.startedMs = Math.round(el(t0));
        run.profiler.reason = reason;
        run.profiler.starts.push({ ms: run.profiler.startedMs, reason });
      } catch (error) {
        run.profiler.errors.push({ ms: Math.round(el(t0)), reason, message: errText(error) });
      } finally {
        run.profiler.starting = false;
      }
    }
    async function startScreencast(reason) {
      try {
        await cdp.send('Page.startScreencast', SCREENCAST_OPTS, 5000);
        run.screencast.starts.push({ ms: Math.round(el(t0)), reason });
      } catch (error) {
        if (run.screencast.errors.length < 20) run.screencast.errors.push({ ms: Math.round(el(t0)), reason, message: String(error && error.message || error) });
      }
    }

    let addScriptId = null;
    try { addScriptId = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: AGENT_SOURCE }); } catch (error) { run.errors.push('addScriptToEvaluateOnNewDocument: ' + errText(error)); }
    await cdp.send('Page.enable', {}, 5000);
    await cdp.send('Runtime.enable', {}, 5000);
    await cdp.send('Log.enable', {}, 5000);
    await cdp.send('Performance.enable', {}, 5000);
    run.agentScriptId = addScriptId ? (addScriptId.identifier || null) : null;
    await startScreencast('initial');

    let lastSummary = null;
    let readySinceMs = null;
    let profilerTriggered = false;
    let fallbackAgentInstalled = false;
    let broughtToFront = false;
    let consecutiveTimeouts = 0;
    const captureDeadline = performance.now() + 18000;
    while (performance.now() < captureDeadline) {
      if (child.exitCode !== null) { run.outcome = 'app-exited-during-capture'; break; }
      const sentMs = el(t0);
      let result;
      let timedOut = false;
      try {
        result = await cdp.send('Runtime.evaluate', { expression: SUMMARY_EXPR, returnByValue: true, awaitPromise: false }, 12000);
      } catch (error) {
        if (String(error && error.message || error).includes('timed out')) timedOut = true;
        run.polls.push({ sentMs: Math.round(sentMs), recvMs: Math.round(el(t0)), rttMs: Math.round(el(t0) - sentMs), timeout: timedOut, error: String(error && error.message || error), agent: false });
        consecutiveTimeouts += 1;
        if (consecutiveTimeouts >= 2 || cdp.closed) break;
        await sleep(150);
        continue;
      }
      const recvMs = el(t0);
      consecutiveTimeouts = 0;
      const value = result && result.result ? result.result.value : null;
      if (result && result.exceptionDetails) {
        run.polls.push({ sentMs: Math.round(sentMs), recvMs: Math.round(recvMs), rttMs: Math.round(recvMs - sentMs), agent: false, exception: String(result.exceptionDetails.text || 'evaluate exception') });
        await sleep(100);
        continue;
      }
      if (!value) { await sleep(100); continue; }
      lastSummary = value;
      const poll = {
        sentMs: Math.round(sentMs),
        recvMs: Math.round(recvMs),
        rttMs: Math.round(recvMs - sentMs),
        pageMs: Math.round(value.at),
        epoch: value.epoch,
        href: value.href,
        readyState: value.readyState,
        visibility: value.visibility,
        agent: value.agent,
        fallback: value.fallback,
        fallbackSub: value.fallbackSub,
        rigCanvas: value.rigCanvas,
        canvases: value.canvases,
        marks: value.marks,
        agentInjectedAt: value.agentInjectedAt,
        agentTimerGaps: value.agentTimerGaps,
        agentRafGaps: value.agentRafGaps,
        agentLongTasks: value.agentLongTasks,
        agentErrors: value.agentErrors
      };
      run.polls.push(poll);
      const appPage = value.href && !value.href.startsWith('about:');
      if (appPage && !profilerTriggered) {
        profilerTriggered = true;
        void startProfiler('app-page');
        void startScreencast('app-page');
      }
      if (appPage && !broughtToFront && value.readyState !== 'loading') {
        broughtToFront = true;
        cdp.send('Page.bringToFront', {}, 3000).catch(() => {});
      }
      if (appPage && !value.agent && !fallbackAgentInstalled && value.readyState !== 'loading') {
        fallbackAgentInstalled = true;
        run.agentInjectionMode = 'runtime-fallback';
        try { await cdp.send('Runtime.evaluate', { expression: AGENT_SOURCE, returnByValue: true }, 5000); } catch (error) { run.errors.push('fallback agent: ' + errText(error)); }
      }
      const ready = value.readyState !== 'loading' && !value.fallback && value.rigCanvas && value.rigCanvas.w > 0 && value.rigCanvas.h > 0;
      if (ready) {
        if (readySinceMs == null) readySinceMs = recvMs;
        if (recvMs - readySinceMs >= 2500) break;
      } else {
        readySinceMs = null;
      }
      await sleep(60);
    }
    run.outcome = run.outcome === 'started' ? 'captured' : run.outcome;
    run.lastSummary = lastSummary;

    if (run.profiler.active) {
      try {
        const stopped = await cdp.send('Profiler.stop', {}, 10000);
        if (stopped && stopped.profile) {
          const profileFile = join(runDir, 'profile.cpuprofile');
          writeFileSync(profileFile, JSON.stringify(stopped.profile));
          run.profilerFile = 'profile.cpuprofile';
          run.profiler.stoppedMs = Math.round(el(t0));
        }
      } catch (error) { run.profiler.errors.push({ ms: Math.round(el(t0)), reason: 'stop', message: errText(error) }); }
      run.profiler.active = false;
    }

    try {
      const finalResult = await cdp.send('Runtime.evaluate', { expression: FINAL_EXPR, returnByValue: true }, 12000);
      run.finalPage = finalResult && finalResult.result ? finalResult.result.value : null;
    } catch (error) { run.errors.push('final evaluate: ' + errText(error)); }

    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 8000);
      if (shot && shot.data) {
        writeFileSync(join(runDir, 'final.png'), Buffer.from(shot.data, 'base64'));
        run.screenshots.push({ atMs: Math.round(el(t0)), file: 'final.png' });
      }
    } catch (error) { run.errors.push('final screenshot: ' + errText(error)); }

    try {
      const gfx = await cdp.send('Runtime.evaluate', { expression: GFX_MODAL_EXPR, returnByValue: true, awaitPromise: true }, 6000);
      run.gfxModal = gfx && gfx.result ? gfx.result.value : null;
      if (gfx && gfx.exceptionDetails) run.errors.push('gfx modal eval exception: ' + String(gfx.exceptionDetails.text || ''));
    } catch (error) { run.errors.push('gfx modal: ' + errText(error)); }

    try {
      const gpu = await cdp.send('Runtime.evaluate', { expression: GPU_EXPR, returnByValue: true, awaitPromise: true }, 10000);
      run.gpu = gpu && gpu.result ? gpu.result.value : null;
    } catch (error) { run.errors.push('gpu probe: ' + errText(error)); }

    try {
      const metrics = await cdp.send('Performance.getMetrics', {}, 5000);
      run.performanceMetrics = (metrics && metrics.metrics || []).reduce((acc, m) => { acc[m.name] = m.value; return acc; }, {});
    } catch (error) { run.errors.push('performance metrics: ' + errText(error)); }

    try { await cdp.send('Page.stopScreencast', {}, 3000); } catch {}
  } catch (error) {
    run.outcome = 'failed';
    run.errors.push('probe: ' + errText(error));
  } finally {
    try { if (cdp) cdp.close(); } catch {}
    await killApp(child);
    run.killedAtMs = Math.round(el(t0));
  }
  if (run.finalPage) {
    computeDerived(run);
    run.agentSummary = run.agentSummary || null;
  }
  run.profilerFile = run.profilerFile || null;
  run.framesSummary = { count: run.frames.length, dropped: run.screencast.dropped, maxGapMs: null, firstFrameMs: run.frames.length ? run.frames[0].receivedMs : null, lastFrameMs: run.frames.length ? run.frames[run.frames.length - 1].receivedMs : null };
  for (let i = 1; i < run.frames.length; i += 1) {
    const gap = run.frames[i].receivedMs - run.frames[i - 1].receivedMs;
    if (run.framesSummary.maxGapMs == null || gap > run.framesSummary.maxGapMs) run.framesSummary.maxGapMs = gap;
  }
  const report = { runIndex, ...run };
  writeFileSync(join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(runDir, 'summary.txt'), buildSummary(run));
  return run;
}

async function main() {
  process.stdout.write('FS-01 首帧诊断探针\n');
  process.stdout.write('将启动桌面端 ' + RUN_COUNT + ' 次（每次约 5–8 秒），期间请不要操作窗口。\n');
  if (process.platform !== 'win32') throw new Error('此探针需要用 Windows Node 运行（' + process.platform + '）');
  if (!existsSync(EXE_SRC)) throw new Error('找不到 Windows 桌面端可执行文件: ' + EXE_SRC);
  const running = detectRunningApp();
  if (running.length) {
    process.stdout.write('检测到正在运行的 FS-01（' + running.join(', ') + '）。请先关闭它，再重新运行本命令。\n');
    process.exitCode = 2;
    return;
  }
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(TMP_DIR, { recursive: true });
  for (const existing of (await import('node:fs')).readdirSync(OUT_DIR)) {
    if (/^run-\d+$/.test(existing)) rmSync(join(OUT_DIR, existing), { recursive: true, force: true });
  }
  copyFileSync(EXE_SRC, EXE_TMP);
  const exeStat = statSync(EXE_SRC);
  process.stdout.write('桌面端: ' + EXE_SRC + '（' + Math.round(exeStat.size / 1024) + ' KiB，修改于 ' + exeStat.mtime.toISOString() + '）\n');
  const meta = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    repoRoot: REPO_ROOT,
    appVersion: PKG.version,
    exeSource: EXE_SRC,
    exeSizeBytes: exeStat.size,
    exeMtime: exeStat.mtime.toISOString(),
    runs: RUN_COUNT,
    webviewArgs: 'remote-debugging-port + remote-allow-origins=*',
    sourceAgent: 'agent.js'
  };
  const runs = [];
  for (let i = 1; i <= RUN_COUNT; i += 1) {
    try { execFileSync('taskkill', ['/IM', 'fs01-first-frame-probe.exe', '/T', '/F'], { stdio: 'ignore' }); } catch {}
    await sleep(300);
    process.stdout.write('\n[' + i + '/' + RUN_COUNT + '] 启动并采样…\n');
    const run = await runOnce(i);
    runs.push(run);
    const mark = run.marksSpawn || {};
    const summaryBits = [];
    if (mark.shellReady) summaryBits.push('shellReady~' + mark.shellReady.spawnMs + 'ms');
    if (mark.appReady) summaryBits.push('appReady~' + mark.appReady.spawnMs + 'ms');
    if (run.pollSummary) summaryBits.push('主线程最长轮询 ' + Math.round(run.pollSummary.maxRttMs) + 'ms');
    if (run.agentSummary) {
      const timerMax = Math.max(0, ...run.agentSummary.timerGaps.map((g) => g.gapMs));
      const rafMax = Math.max(0, ...run.agentSummary.rafGaps.map((g) => g.gapMs));
      summaryBits.push('Timer停顿 ' + timerMax + 'ms');
      summaryBits.push('rAF停顿 ' + rafMax + 'ms');
    }
    if (run.framesSummary) summaryBits.push('帧 ' + run.framesSummary.count + ' 张');
    summaryBits.push('结果 ' + run.outcome);
    process.stdout.write('  完成: ' + summaryBits.join(' | ') + '\n');
    if (run.outcome === 'failed') process.stdout.write('  失败: ' + (run.errors[0] || '未知') + '\n');
    await sleep(1500);
  }
  const report = { meta, runs };
  writeFileSync(join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  const overall = { meta, generatedAt: new Date().toISOString(), runSummaries: runs.map((run) => ({ run: run.runIndex, outcome: run.outcome, marksSpawn: run.marksSpawn || null, pollSummary: run.pollSummary || null, agentSummary: run.agentSummary ? { ...run.agentSummary, stateChanges: undefined } : null, backendSummary: run.backendSummary || null, framesSummary: run.framesSummary || null, profilerFile: run.profilerFile || null, errors: run.errors })) };
  writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(overall, null, 2));
  writeFileSync(join(OUT_DIR, 'summary.txt'), runs.map(buildSummary).join('\n\n'));
  process.stdout.write('\n全部完成。报告与逐帧截图已写入: ' + relative(REPO_ROOT, OUT_DIR) + '\n');
  process.stdout.write('原始产物位于 target/（Git 忽略）；需要留档时请按 tools/first-frame-probe/README.md 归档。\n');
}

main().catch((error) => {
  process.stderr.write('探针失败: ' + errText(error) + '\n');
  process.exitCode = 1;
});
