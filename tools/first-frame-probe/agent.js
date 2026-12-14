(() => {
  if (window.__ffpAgent) return;
  const now = () => performance.now();
  const state = {
    version: 1,
    injectedAt: now(),
    hrefAtInstall: location.href,
    readyStateAtInstall: document.readyState,
    visibilityAtInstall: document.visibilityState,
    events: [],
    stateChanges: [],
    longTasks: [],
    timerGaps: [],
    raf: { count: 0, first: null, last: null, gaps: [] },
    errors: [],
    marksFromObserver: [],
    lastStateKey: '',
    backendSubText: null,
  };
  window.__ffpAgent = state;
  const push = (type, extra) => {
    state.events.push(Object.assign({ t: now(), type }, extra || {}));
    if (state.events.length > 400) state.events.splice(0, 100);
  };
  const snap = () => {
    const fallback = document.querySelector('.rig-stage-fallback');
    let fallbackSub = null;
    if (fallback) {
      const sub = fallback.querySelector('.rig-stage-fallback-sub');
      fallbackSub = sub ? (sub.textContent || '').trim() : null;
      if (fallbackSub) state.backendSubText = fallbackSub;
    }
    const rigCanvas = document.querySelector('#rigStagePane canvas');
    const canvases = Array.from(document.querySelectorAll('canvas')).map((c) =>
      (c.id || c.className || 'canvas') + ':' + c.width + 'x' + c.height + '@' + c.clientWidth + 'x' + c.clientHeight);
    return {
      href: location.href,
      readyState: document.readyState,
      visibility: document.visibilityState,
      fallback: !!fallback,
      fallbackSub,
      rigCanvas: rigCanvas ? { w: rigCanvas.width, h: rigCanvas.height, cw: rigCanvas.clientWidth, ch: rigCanvas.clientHeight } : null,
      canvases,
      oscLoader: document.querySelectorAll('.osc-boot-loading').length,
      sketchLoader: document.querySelectorAll('.fs01-sketch-suspense').length,
    };
  };
  const recordState = (t) => {
    const s = snap();
    const key = JSON.stringify(s);
    if (key === state.lastStateKey) return;
    state.lastStateKey = key;
    state.stateChanges.push(Object.assign({ t }, s));
    if (state.stateChanges.length > 600) state.stateChanges.splice(0, 100);
  };
  recordState(now());
  push('agent-installed');
  document.addEventListener('DOMContentLoaded', () => push('DOMContentLoaded'));
  window.addEventListener('load', () => push('load'));
  window.addEventListener('error', (event) => {
    state.errors.push({ t: now(), type: 'error', message: String(event.message || ''), source: event.filename || null, line: event.lineno || null });
  });
  window.addEventListener('unhandledrejection', (event) => {
    let reason = '';
    try { reason = String(event.reason && (event.reason.stack || event.reason.message) || event.reason); } catch { reason = 'unprintable'; }
    state.errors.push({ t: now(), type: 'unhandledrejection', message: reason.slice(0, 800) });
  });
  try {
    const markObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.marksFromObserver.push({ name: entry.name, startTime: entry.startTime, entryType: entry.entryType });
        push('performance-mark', { name: entry.name, startTime: entry.startTime });
      }
    });
    markObserver.observe({ type: 'mark', buffered: true });
  } catch (error) {
    state.markObserverError = String(error);
  }
  try {
    const longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.longTasks.push({ startTime: entry.startTime, duration: entry.duration, name: entry.name });
      }
    });
    longTaskObserver.observe({ type: 'longtask', buffered: true });
  } catch (error) {
    state.longTaskObserverError = String(error);
  }
  let lastTick = now();
  const timer = setInterval(() => {
    const t = now();
    const gap = t - lastTick;
    if (gap > 80) {
      state.timerGaps.push({ from: lastTick, to: t, gap });
      if (state.timerGaps.length > 80) state.timerGaps.shift();
    }
    lastTick = t;
    recordState(t);
    if (t > 30000) clearInterval(timer);
  }, 50);
  const raf = (t) => {
    const r = state.raf;
    if (r.first === null) r.first = t;
    if (r.last !== null) {
      const gap = t - r.last;
      if (gap > 100) {
        r.gaps.push({ from: r.last, to: t, gap });
        if (r.gaps.length > 80) r.gaps.shift();
      }
    }
    r.last = t;
    r.count += 1;
    if (now() < 30000) requestAnimationFrame(raf);
  };
  requestAnimationFrame(raf);
})();