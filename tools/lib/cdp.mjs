import { launchChromeProcess, sleep } from './chrome.mjs';

export async function findPageTarget(port, {
  pageUrl = null,
  attempts = 100,
  delayMs = 100,
  errorClass: ErrorCtor = Error,
  notFoundMessage = null,
} = {}) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      const target = list.find((t) => {
        if (t.type !== 'page' || !t.webSocketDebuggerUrl) return false;
        if (!pageUrl) return true;
        return t.url === pageUrl
          || (pageUrl.startsWith('file://') && t.url.startsWith('file://'))
          || (pageUrl.startsWith('http') && t.url.startsWith(pageUrl));
      });
      if (target) return target;
    } catch {
    }
    await sleep(delayMs);
  }
  throw new ErrorCtor(
    notFoundMessage || (pageUrl ? 'Chrome did not expose the test page' : 'Chrome page target unavailable'),
  );
}

export function connectCdpSocket(wsUrl, { errorClass: ErrorCtor = Error } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolvePromise(ws);
    ws.onerror = () => rejectPromise(new ErrorCtor('CDP websocket connection failed'));
  });
}

export async function launchCdpSession({
  chromePath,
  profilePrefix = 'fs-cdp-',
  width = 1440,
  height = 900,
  url = 'about:blank',
  gpuMode = 'webgpu-auto',
  flags = null,
  extraFlags = [],
  stderrLimit = 16000,
  onStderrLine = null,
  cleanups = null,
  cleanupDelayMs = 150,
  devToolsPortAttempts = 120,
  devToolsPortDelayMs = 100,
  devToolsErrorMessage = null,
  matchPageUrl = null,
  targetAttempts = 100,
  targetDelayMs = 100,
  targetNotFoundMessage = null,
  timeoutMs = null,
  timeoutMessage = null,
  enablePage = true,
  enableRuntime = true,
  enableLog = true,
  enableNetwork = true,
  enablePerformance = false,
  enableHeapProfiler = false,
  bringToFront = false,
  disableCache = false,
  autoAttachWorkers = true,
  runIfWaitingForDebugger = false,
  emulateViewport = false,
  emulateMobile = null,
  initScript = null,
  allowedOrigin = null,
  mergeConsoleIntoPageErrors = false,
  prefixWorkerConsoleErrors = false,
  onEvent = null,
  errorClass: ErrorCtor = Error,
} = {}) {
  let socket = null;
  let socketClosed = false;
  let closed = false;
  let watchdog = null;
  const pending = new Map();

  const rejectPending = (reason) => {
    if (!pending.size) return;
    const error = new ErrorCtor(reason);
    const entries = Array.from(pending.values());
    pending.clear();
    for (const entry of entries) entry.reject(error);
  };

  let proc = null;

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    socketClosed = true;
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    rejectPending('CDP session closed');
    try {
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        socket.close();
      }
    } catch {}
    if (proc) {
      await proc.cleanup();
    }
  };

  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    watchdog = setTimeout(() => {
      cleanup().finally(() => {
        console.error(timeoutMessage || `FATAL CDP session timed out after ${timeoutMs} ms`);
        process.exit(2);
      });
    }, timeoutMs);
  }

  try {
    proc = await launchChromeProcess({
      chromePath,
      profilePrefix,
      width,
      height,
      url,
      gpuMode,
      flags,
      extraFlags,
      stderrLimit,
      onStderrLine,
      onUnexpectedExit: (code, signal) => {
        if (!closed) {
          socketClosed = true;
          rejectPending(`Chrome exited unexpectedly (${signal || code})`);
        }
      },
      cleanups,
      cleanupDelayMs,
      devToolsPortAttempts,
      devToolsPortDelayMs,
      errorClass: ErrorCtor,
      devToolsErrorMessage,
    });

    proc.setBeforeKill(() => {
      closed = true;
      socketClosed = true;
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      rejectPending('CDP session closed');
      try {
        if (socket) {
          socket.onclose = null;
          socket.onerror = null;
          socket.close();
        }
      } catch {}
    });

    const target = await findPageTarget(proc.port, {
      pageUrl: matchPageUrl,
      attempts: targetAttempts,
      delayMs: targetDelayMs,
      errorClass: ErrorCtor,
      notFoundMessage: targetNotFoundMessage,
    });

    socket = await connectCdpSocket(target.webSocketDebuggerUrl, { errorClass: ErrorCtor });

    socket.onclose = (event) => {
      socketClosed = true;
      const code = event && typeof event.code === 'number' ? event.code : 'unknown';
      rejectPending(`CDP websocket closed (code ${code})`);
    };
    socket.onerror = () => {
      socketClosed = true;
      rejectPending('CDP websocket error');
    };

    let nextId = 0;
    const pageErrors = [];
    const consoleErrors = [];
    const workerErrors = [];
    const logErrors = [];
    const networkErrors = [];
    const networkFailures = [];
    const httpErrors = [];
    const serverErrors = [];
    const eventErrors = [];
    const requestUrls = [];
    const externalRequests = [];
    const requestUrlById = new Map();

    const send = (method, params = {}, sessionId = undefined) => new Promise((resolvePromise, rejectPromise) => {
      if (closed || socketClosed || !socket || socket.readyState !== WebSocket.OPEN) {
        rejectPromise(new ErrorCtor('CDP websocket is closed'));
        return;
      }
      const id = ++nextId;
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        pending.delete(id);
        rejectPromise(new ErrorCtor(`CDP websocket send failed: ${error?.message || error}`));
      }
    });

    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const req = pending.get(msg.id);
        if (req) {
          pending.delete(msg.id);
          if (msg.error) req.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else req.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Target.attachedToTarget' && autoAttachWorkers) {
        const sid = msg.params?.sessionId;
        if (sid) {
          void send('Runtime.enable', {}, sid).catch(() => {});
          if (enableLog) void send('Log.enable', {}, sid).catch(() => {});
          if (runIfWaitingForDebugger) void send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
        }
        return;
      }

      if (onEvent) {
        try {
          onEvent(msg);
        } catch (error) {
          const errMsg = `CDP onEvent error (${msg.method || 'unknown'}): ${error?.message || String(error)}`;
          console.error(errMsg);
          eventErrors.push(errMsg);
          pageErrors.push(errMsg);
        }
      }

      const isWorker = Boolean(msg.sessionId);
      if (msg.method === 'Network.requestWillBeSent') {
        const reqUrl = msg.params?.request?.url;
        const reqId = msg.params?.requestId;
        if (reqId && reqUrl) requestUrlById.set(reqId, reqUrl);
        if (reqUrl) {
          requestUrls.push(reqUrl);
          if (allowedOrigin && /^https?:\/\//i.test(reqUrl)) {
            try {
              if (new URL(reqUrl).origin !== allowedOrigin) {
                externalRequests.push(reqUrl);
              }
            } catch {
              externalRequests.push(reqUrl);
            }
          }
        }
      } else if (msg.method === 'Network.loadingFailed' && !msg.params?.canceled) {
        const reqId = msg.params?.requestId;
        const failedUrl = (reqId && requestUrlById.get(reqId)) || 'unknown';
        const type = msg.params?.type || 'net';
        const errorText = msg.params?.errorText || 'failed';
        networkErrors.push(`${type}: ${errorText}`);
        networkFailures.push({ url: failedUrl, type, errorText });
      } else if (msg.method === 'Network.responseReceived' && (msg.params?.response?.status ?? 0) >= 400) {
        const r = msg.params.response;
        const entry = `${r.status} ${r.url}`;
        httpErrors.push(entry);
        if (r.status >= 500) {
          serverErrors.push(entry);
        }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        const txt = mergeConsoleIntoPageErrors
          ? (d?.text || 'exception')
          : (d?.exception?.description || d?.text || 'Runtime exception');
        if (isWorker) workerErrors.push(txt);
        else pageErrors.push(txt);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (isWorker) {
          workerErrors.push(prefixWorkerConsoleErrors ? `console.error: ${txt}` : txt);
        } else if (mergeConsoleIntoPageErrors) {
          pageErrors.push(txt);
          consoleErrors.push(txt);
        } else {
          consoleErrors.push(txt);
        }
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        const e = msg.params.entry;
        const txt = `[${e.source || 'log'}] ${e.text || ''}${e.url ? ' (' + e.url + ')' : ''}`;
        if (isWorker) workerErrors.push(txt);
        else logErrors.push(txt);
      }
    };

    const evaluate = async (expression, optsOrTimeout = {}) => {
      const opts = typeof optsOrTimeout === 'number'
        ? { timeoutMs: optsOrTimeout }
        : (optsOrTimeout || {});
      const { awaitPromise = true, timeoutMs: evalTimeoutMs = null } = opts;

      const call = send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise,
      });

      let res;
      if (typeof evalTimeoutMs === 'number' && evalTimeoutMs > 0) {
        let timer = null;
        try {
          res = await Promise.race([
            call,
            new Promise((_, rejectPromise) => {
              timer = setTimeout(
                () => rejectPromise(new Error(`Runtime.evaluate timed out (${evalTimeoutMs} ms)`)),
                evalTimeoutMs,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        res = await call;
      }

      if (res.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description
          || res.exceptionDetails.text
          || JSON.stringify(res.exceptionDetails.exception || res.exceptionDetails);
        throw new Error(desc);
      }
      return res.result?.value;
    };

    const evaluateJson = async (expression, evalOpts = {}) => {
      const str = await evaluate(`Promise.resolve(${expression}).then((v) => JSON.stringify(v))`, evalOpts);
      return JSON.parse(str);
    };

    if (enablePage) await send('Page.enable');
    if (enableRuntime) await send('Runtime.enable');
    if (enableLog) await send('Log.enable');
    if (enableNetwork) await send('Network.enable');
    if (enablePerformance) await send('Performance.enable');
    if (enableHeapProfiler) await send('HeapProfiler.enable');
    if (disableCache) await send('Network.setCacheDisabled', { cacheDisabled: true });
    if (bringToFront) await send('Page.bringToFront');
    if (autoAttachWorkers) {
      await send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
    }
    if (emulateViewport) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: emulateMobile !== null ? Boolean(emulateMobile) : width < 600,
      });
    }
    if (initScript) {
      const scripts = Array.isArray(initScript) ? initScript : [initScript];
      for (const source of scripts) {
        if (source) await send('Page.addScriptToEvaluateOnNewDocument', { source });
      }
    }

    return {
      port: proc.port,
      send,
      evaluate,
      evaluateJson,
      pageErrors,
      consoleErrors,
      workerErrors,
      logErrors,
      networkErrors,
      networkFailures,
      httpErrors,
      serverErrors,
      eventErrors,
      requestUrls,
      networkRequests: requestUrls,
      externalRequests,
      getStderr: proc.getStderr,
      close: cleanup,
    };
  } catch (error) {
    const stderr = proc ? proc.getStderr() : '';
    await cleanup();
    if (ErrorCtor !== Error && !(error instanceof ErrorCtor)) {
      const tail = stderr ? '; chrome stderr: ' + stderr.trim().split('\n').slice(-5).join(' | ') : '';
      throw new ErrorCtor((error?.message || String(error)) + tail);
    }
    throw error;
  }
}

export const KTX2_WORKER_POOL_MAX_BLOB_WORKERS = 4;

export function buildBusinessWorkerProbeScript({
  globalName = '__FS01_WORKER_PROBE__',
  maxKtx2BlobWorkers = KTX2_WORKER_POOL_MAX_BLOB_WORKERS,
} = {}) {
  const safeCap = Number.isInteger(maxKtx2BlobWorkers) && maxKtx2BlobWorkers > 0
    ? maxKtx2BlobWorkers
    : KTX2_WORKER_POOL_MAX_BLOB_WORKERS;
  return `(() => {
  if (window[${JSON.stringify(globalName)}] || typeof window.Worker !== 'function') return;
  const MAX_KTX2_BLOB_WORKERS = ${safeCap};
  const NativeWorker = window.Worker;
  const created = [];
  const business = [];
  let ktx2BlobCreated = 0;
  let unattributedBlobCreated = 0;
  const isKtx2CallStack = (stack) => /__fs01Ktx2WorkerPoolCreate__|KTX2Loader/.test(stack);
  window.Worker = class ObservedWorker extends NativeWorker {
    constructor(scriptURL, options) {
      const url = typeof scriptURL === 'string' ? scriptURL : String(scriptURL);
      const isBlob = url.startsWith('blob:');
      const type = options && typeof options.type === 'string' ? options.type : 'classic';
      const stack = String(new Error().stack || '');
      const isKtx2Stack = isKtx2CallStack(stack);
      let poolOverflow = false;
      if (isBlob && type !== 'module' && isKtx2Stack) {
        ktx2BlobCreated += 1;
        if (ktx2BlobCreated > MAX_KTX2_BLOB_WORKERS) {
          poolOverflow = true;
        }
      } else if (isBlob) {
        unattributedBlobCreated += 1;
      }
      const entry = {
        url,
        type,
        isBlob,
        isKtx2Stack,
        poolOverflow,
        stack: stack.split('\\n').slice(0, 6).join('\\n'),
      };
      created.push(entry);
      if (!isBlob || type === 'module' || !isKtx2Stack || poolOverflow) {
        business.push(entry);
      }
      if (options !== undefined) {
        super(scriptURL, options);
      } else {
        super(scriptURL);
      }
    }
  };
  if (typeof window.SharedWorker === 'function') {
    const NativeSharedWorker = window.SharedWorker;
    window.SharedWorker = class ObservedSharedWorker extends NativeSharedWorker {
      constructor(scriptURL, options) {
        const url = typeof scriptURL === 'string' ? scriptURL : String(scriptURL);
        const stack = String(new Error().stack || '');
        const entry = {
          url,
          type: 'shared',
          isBlob: url.startsWith('blob:'),
          isKtx2Stack: false,
          poolOverflow: false,
          stack: stack.split('\\n').slice(0, 6).join('\\n'),
        };
        created.push(entry);
        business.push(entry);
        if (options !== undefined) {
          super(scriptURL, options);
        } else {
          super(scriptURL);
        }
      }
    };
  }
  Object.defineProperty(window, ${JSON.stringify(globalName)}, {
    value: {
      snapshot() {
        return {
          totalCreated: created.length,
          blobCreated: created.filter((entry) => entry.isBlob).length,
          ktx2BlobCreated,
          maxKtx2BlobWorkers: MAX_KTX2_BLOB_WORKERS,
          poolWithinLimit: ktx2BlobCreated <= MAX_KTX2_BLOB_WORKERS,
          unattributedBlobCreated,
          businessCreated: business.length,
          businessWorkers: business.slice(),
        };
      },
    },
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;
}

export function buildCanvas2dUploadProbeScript({
  globalName = '__FS01_R4_PROBE__',
  trackLongTasks = false,
} = {}) {
  const longTaskFields = trackLongTasks
    ? `
    longTasks: [],
    longTaskObserverSupported: false,
    longTaskObserverError: null,
    clearLongTasks() {
      drainLongTasks(false);
      this.longTasks.length = 0;
    },`
    : '';

  const longTaskSnapshotFields = trackLongTasks
    ? `
        longTasks: this.longTasks.slice(),
        longTaskCount: this.longTasks.length,
        longTaskObserverSupported: this.longTaskObserverSupported,
        longTaskObserverError: this.longTaskObserverError,`
    : '';

  const longTaskSetup = trackLongTasks
    ? `
  let longTaskObs = null;
  const recordLongTaskEntry = (entry) => {
    if (entry && entry.duration > 50) {
      probe.longTasks.push({
        startTime: Number(entry.startTime.toFixed(2)),
        duration: Number(entry.duration.toFixed(2)),
      });
    }
  };
  const drainLongTasks = (record) => {
    if (!longTaskObs || typeof longTaskObs.takeRecords !== 'function') return;
    for (const entry of longTaskObs.takeRecords()) {
      if (record) recordLongTaskEntry(entry);
    }
  };`
    : `
  const drainLongTasks = () => {};`;

  const longTaskObserver = trackLongTasks
    ? `
  try {
    longTaskObs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        recordLongTaskEntry(entry);
      }
    });
    longTaskObs.observe({ entryTypes: ['longtask'] });
    probe.longTaskObserverSupported = true;
  } catch (error) {
    probe.longTaskObserverSupported = false;
    probe.longTaskObserverError = String(error?.message || error);
  }`
    : '';

  return `(() => {${longTaskSetup}
  const probe = {
    canvas2dContexts: 0,
    oscilloscope2dFallbackContexts: 0,
    nonExemptCanvas2dContexts: 0,
    offscreen2dContexts: 0,
    canvas2dImageBitmaps: 0,
    canvas2dTextureUploads: 0,
    sources: [],
    nonExempt2dStacks: [],${longTaskFields}
    snapshot() {
      drainLongTasks(true);
      return {
        canvas2dContexts: this.canvas2dContexts,
        oscilloscope2dFallbackContexts: this.oscilloscope2dFallbackContexts,
        nonExemptCanvas2dContexts: this.nonExemptCanvas2dContexts,
        offscreen2dContexts: this.offscreen2dContexts,
        canvas2dImageBitmaps: this.canvas2dImageBitmaps,
        canvas2dTextureUploads: this.canvas2dTextureUploads,
        sources: this.sources.slice(0, 10),
        nonExempt2dStacks: this.nonExempt2dStacks.slice(0, 5),${longTaskSnapshotFields}
      };
    },
  };
  const osc2dFallbackSym = Symbol.for('fs01.oscilloscope.canvas2dFallback');
  const isOscilloscope2dFallback = (canvas) => Boolean(
    canvas
    && (
      canvas[osc2dFallbackSym] === true
      || (typeof canvas.getAttribute === 'function'
          && canvas.getAttribute('data-fs01-osc-2d-fallback') === 'true')
    )
  );
  const canvas2dSet = new WeakSet();
  const tag2d = (obj) => {
    if (obj && (typeof obj === 'object' || typeof obj === 'function')) {
      try { canvas2dSet.add(obj); } catch {}
    }
  };
  const isCanvasElement = (v) =>
    (typeof HTMLCanvasElement !== 'undefined' && v instanceof HTMLCanvasElement) ||
    (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas);
  const isCanvas2dSource = (v) => {
    if (!v || typeof v !== 'object') return false;
    if (canvas2dSet.has(v)) return true;
    if (isCanvasElement(v)) return true;
    if (typeof CanvasRenderingContext2D !== 'undefined' && v instanceof CanvasRenderingContext2D) return true;
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined' && v instanceof OffscreenCanvasRenderingContext2D) return true;
    if (v.buffer && canvas2dSet.has(v.buffer)) return true;
    return false;
  };
  const wrap2dCtx = (ctx) => {
    if (!ctx || ctx.__fs01Wrapped2d) return ctx;
    ctx.__fs01Wrapped2d = true;
    tag2d(ctx);
    if (typeof ctx.getImageData === 'function') {
      const origGetImageData = ctx.getImageData;
      ctx.getImageData = function (...args) {
        const res = origGetImageData.apply(this, args);
        tag2d(res);
        if (res && res.data) {
          tag2d(res.data);
          if (res.data.buffer) tag2d(res.data.buffer);
        }
        return res;
      };
    }
    return ctx;
  };
  if (typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.getContext === 'function') {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      const ctx = origGetContext.call(this, type, attrs);
      if (type === '2d' && ctx) {
        probe.canvas2dContexts += 1;
        tag2d(this);
        if (isOscilloscope2dFallback(this)) {
          probe.oscilloscope2dFallbackContexts += 1;
        } else if (!this.__fs01TestReadback) {
          probe.nonExemptCanvas2dContexts += 1;
          if (probe.nonExempt2dStacks.length < 5) {
            probe.nonExempt2dStacks.push(new Error('getContext(2d) id=' + (this.id || '')).stack || '2d');
          }
        }
        return wrap2dCtx(ctx);
      }
      return ctx;
    };
  }
  if (typeof OffscreenCanvas !== 'undefined' && typeof OffscreenCanvas.prototype.getContext === 'function') {
    const origOff = OffscreenCanvas.prototype.getContext;
    OffscreenCanvas.prototype.getContext = function (type, attrs) {
      const ctx = origOff.call(this, type, attrs);
      if (type === '2d' && ctx) {
        probe.offscreen2dContexts += 1;
        probe.nonExemptCanvas2dContexts += 1;
        tag2d(this);
        if (probe.nonExempt2dStacks.length < 5) {
          probe.nonExempt2dStacks.push(new Error('OffscreenCanvas.getContext(2d)').stack || 'offscreen2d');
        }
        return wrap2dCtx(ctx);
      }
      return ctx;
    };
  }
  if (typeof window.createImageBitmap === 'function') {
    const origCreateBitmap = window.createImageBitmap.bind(window);
    window.createImageBitmap = function (source, ...rest) {
      const from2d = isCanvas2dSource(source);
      if (from2d) probe.canvas2dImageBitmaps += 1;
      const promise = origCreateBitmap(source, ...rest);
      if (from2d && promise && typeof promise.then === 'function') {
        return promise.then((bmp) => {
          tag2d(bmp);
          return bmp;
        });
      }
      return promise;
    };
  }
  const wrapWebGL = (Ctor, fns) => {
    if (!Ctor || !Ctor.prototype) return;
    for (const fn of fns) {
      const orig = Ctor.prototype[fn];
      if (typeof orig !== 'function') continue;
      Ctor.prototype[fn] = function (...args) {
        for (const arg of args) {
          if (isCanvas2dSource(arg)) {
            probe.canvas2dTextureUploads += 1;
            probe.sources.push('webgl:' + fn);
            break;
          }
        }
        return orig.apply(this, args);
      };
    }
  };
  if (typeof WebGLRenderingContext !== 'undefined') {
    wrapWebGL(WebGLRenderingContext, ['texImage2D', 'texSubImage2D']);
  }
  if (typeof WebGL2RenderingContext !== 'undefined') {
    wrapWebGL(WebGL2RenderingContext, ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D']);
  }
  if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype) {
    if (typeof GPUQueue.prototype.copyExternalImageToTexture === 'function') {
      const origCopy = GPUQueue.prototype.copyExternalImageToTexture;
      GPUQueue.prototype.copyExternalImageToTexture = function (source, ...rest) {
        if (source && isCanvas2dSource(source.source)) {
          probe.canvas2dTextureUploads += 1;
          probe.sources.push('webgpu:copyExternalImageToTexture');
        }
        return origCopy.call(this, source, ...rest);
      };
    }
    if (typeof GPUQueue.prototype.writeTexture === 'function') {
      const origWrite = GPUQueue.prototype.writeTexture;
      GPUQueue.prototype.writeTexture = function (destination, data, ...rest) {
        if (isCanvas2dSource(data)) {
          probe.canvas2dTextureUploads += 1;
          probe.sources.push('webgpu:writeTexture');
        }
        return origWrite.call(this, destination, data, ...rest);
      };
    }
  }${longTaskObserver}
  Object.defineProperty(window, ${JSON.stringify(globalName)}, {
    value: probe,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;
}

export async function waitForBootMilestones(cdp, {
  waitForAppReady = true,
  timeoutMs = 60000,
  pollMs = 40,
  includePwaDiag = false,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const boot = await cdp.evaluate('window.__FS01_BOOT__ || null').catch(() => null);
    if (boot && typeof boot.shellReadyMs === 'number') {
      if (!waitForAppReady || typeof boot.appReadyMs === 'number') {
        return boot;
      }
    }
    await sleep(pollMs);
  }
  const diag = await cdp.evaluate(`(() => {
    const host = window.__FS01_WORKSTATION__ || window.__FS01_WORKBENCH__ || null;
    const store = host?.store || null;
    return {
      boot: window.__FS01_BOOT__ || null,
      bootError: store?.bootError?.() || null,
      shellReady: store?.shellReady?.() || false,
      appReady: store?.appReady?.() || false,
      hasLatestFrame: Boolean(host?.getLatestFrameBuffers?.()),
      rendererStats: host?.getRendererStats?.() || null,${includePwaDiag ? '\n      pwa: window.__FS01_PWA__ || null,' : ''}
    };
  })()`).catch(() => null);
  throw new Error(
    `Timed out waiting for boot milestones (${waitForAppReady ? 'app-ready' : 'shell-ready'}): ${JSON.stringify(diag)} pageErrors=${JSON.stringify(cdp.pageErrors)} consoleErrors=${JSON.stringify(cdp.consoleErrors)}`,
  );
}

export async function probeGpuDiagnostics(cdp, { includeWebGpu = false } = {}) {
  if (!includeWebGpu) {
    return cdp.evaluate(`(() => {
      let webglRenderer = null;
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2');
        const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
        if (dbg && gl) webglRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {}
      return { webglRenderer };
    })()`);
  }

  return cdp.evaluate(`(async () => {
    let webglVendor = null;
    let webglRenderer = null;
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
      if (dbg && gl) {
        webglVendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || '');
        webglRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
      }
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {}
    let webgpuAdapter = null;
    try {
      if (navigator.gpu) {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          const info = adapter.info
            || (typeof adapter.requestAdapterInfo === 'function' ? await adapter.requestAdapterInfo() : null);
          webgpuAdapter = {
            isFallbackAdapter: Boolean(adapter.isFallbackAdapter ?? info?.isFallbackAdapter),
            vendor: info?.vendor || null,
            architecture: info?.architecture || null,
            device: info?.device || null,
            description: info?.description || null,
          };
        }
      }
    } catch {}
    return { webglVendor, webglRenderer, webgpuAdapter };
  })()`);
}

export async function quiesceGpuQueue(cdp, { settleFrames = 0 } = {}) {
  const startedAt = performance.now();
  let captured = false;
  const syncSurface = async () => {
    try {
      await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      captured = true;
    } catch {}
  };
  await syncSurface();
  const frames = Math.max(0, Math.floor(settleFrames));
  if (frames > 0) {
    await cdp.evaluate(`(async () => {
      for (let i = 0; i < ${frames}; i += 1) {
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      }
    })()`).catch(() => {});
    await syncSurface();
  }
  return {
    drainedMs: Number((performance.now() - startedAt).toFixed(2)),
    captured,
  };
}
