(() => {
  if (window.__ffpAgent) return;
  const now = () => performance.now();
  const TRACKED_MARKS = new Set([
    'fs01-shell-ready',
    'fs01-gpu-context-ready',
    'fs01-first-frame-fence',
    'fs01-app-ready',
    'fs01-boot-failed',
  ]);
  const state = {
    version: 2,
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
    marksByName: {},
    lastStateKey: '',
    backendSubText: null,
    lastViewportRect: null,
    lastWindowSize: null,
    hostMilestoneRecord: null,
  };
  window.__ffpAgent = state;
  const push = (type, extra) => {
    state.events.push(Object.assign({ t: now(), type }, extra || {}));
    if (state.events.length > 400) state.events.splice(0, 100);
  };
  let tauriInvokeHooked = false;
  const hookTauriInvoke = () => {
    if (tauriInvokeHooked) return;
    try {
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== 'function') return;
      const origInvoke = internals.invoke;
      internals.invoke = function (cmd, args) {
        const res = origInvoke.apply(this, arguments);
        if (cmd === 'fs01_report_milestone' && res && typeof res.then === 'function') {
          res.then((record) => {
            if (record && typeof record === 'object') {
              state.hostMilestoneRecord = record;
              push('host-milestone-record', {
                milestone: args && args.payload ? args.payload.milestone : null,
                spawnToWindowRevealedMs: record.spawnToWindowRevealedMs ?? null,
                spawnToFirstFrameFenceMs: record.spawnToFirstFrameFenceMs ?? null,
              });
            }
          }).catch(() => {});
        }
        return res;
      };
      tauriInvokeHooked = true;
    } catch {}
  };
  hookTauriInvoke();
  const hasMark = (name) => {
    if (state.marksByName[name] != null) return true;
    try {
      const entries = performance.getEntriesByName(name, 'mark');
      if (entries && entries.length > 0) {
        state.marksByName[name] = entries[0].startTime;
        return true;
      }
    } catch {}
    return false;
  };
  const readPersistedWorkspaceMode = () => {
    try {
      const raw = localStorage.getItem('fs01.v011.ui-layout');
      if (raw === null) return { present: false, workspaceMode: 'rig', parseError: null };
      const parsed = JSON.parse(raw);
      const mode = parsed && typeof parsed === 'object'
        ? (parsed.layout && typeof parsed.layout.workspaceMode === 'string'
          ? parsed.layout.workspaceMode
          : (typeof parsed.workspaceMode === 'string' ? parsed.workspaceMode : 'rig'))
        : 'rig';
      return { present: true, workspaceMode: mode, parseError: null };
    } catch (error) {
      return { present: true, workspaceMode: null, parseError: String(error) };
    }
  };
  const readWorkspaceMode = () => {
    const shell = document.querySelector('#workstationShell');
    const attr = shell ? shell.getAttribute('data-workspace') : null;
    if (attr) return attr;
    try {
      const ws = window.__FS01_WORKSTATION__;
      if (ws && ws.store && typeof ws.store.workspaceMode === 'function') {
        return ws.store.workspaceMode();
      }
    } catch {}
    return null;
  };
  const readPresentationState = (fallback, hasRigCanvas, workspaceMode) => {
    try {
      const ws = window.__FS01_WORKSTATION__;
      if (ws && ws.store && ws.store.viewport && typeof ws.store.viewport.presentationState === 'function') {
        return ws.store.viewport.presentationState();
      }
    } catch {}
    const bootFailed = hasMark('fs01-boot-failed');
    const bootErrorEl = document.querySelector('.rig-boot-error');
    const fallbackError = !!(fallback && fallback.classList && fallback.classList.contains('is-error'));
    if (bootFailed || bootErrorEl || fallbackError) return 'failed';
    if (workspaceMode && workspaceMode !== 'rig') return 'dormant';
    const rigPane = document.querySelector('#rigStagePane');
    if (!rigPane) return 'booting';
    const underlay = document.querySelector('#rigStageUnderlay');
    const underlayInert = !!(underlay && (underlay.hasAttribute('inert') || underlay.inert === true));
    const suspended = rigPane.getAttribute('data-suspended') === 'true';
    const hasFence = hasMark('fs01-first-frame-fence');
    const hasAppReady = hasMark('fs01-app-ready');
    if (!fallback && (!underlayInert || (suspended && (hasFence || hasAppReady)))) return 'presenting';
    if (fallback || underlayInert || hasRigCanvas || hasFence) return 'preparing';
    return 'booting';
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
    const vp = document.querySelector('#viewport');
    const vpRectRaw = vp ? vp.getBoundingClientRect() : null;
    const viewportRect = vpRectRaw
      ? {
          x: Math.round(vpRectRaw.left * 100) / 100,
          y: Math.round(vpRectRaw.top * 100) / 100,
          width: Math.round(vpRectRaw.width * 100) / 100,
          height: Math.round(vpRectRaw.height * 100) / 100,
        }
      : null;
    const windowSize = { width: window.innerWidth, height: window.innerHeight };
    if (viewportRect && viewportRect.width > 0 && viewportRect.height > 0) {
      state.lastViewportRect = viewportRect;
      state.lastWindowSize = windowSize;
    }
    const workspaceMode = readWorkspaceMode();
    const persistedLayout = readPersistedWorkspaceMode();
    const hasRigCanvas = !!(rigCanvas && rigCanvas.width > 0 && rigCanvas.height > 0);
    const presentationState = readPresentationState(fallback, hasRigCanvas, workspaceMode);
    const bootErrorEl = document.querySelector('.rig-boot-error-text') || document.querySelector('.rig-boot-error');
    const bootErrorText = bootErrorEl ? (bootErrorEl.textContent || '').trim() : null;
    const canvases = Array.from(document.querySelectorAll('canvas')).map((c) =>
      (c.id || c.className || 'canvas') + ':' + c.width + 'x' + c.height + '@' + c.clientWidth + 'x' + c.clientHeight);
    return {
      href: location.href,
      readyState: document.readyState,
      visibility: document.visibilityState,
      dpr: window.devicePixelRatio || 1,
      windowSize,
      viewportRect,
      workspaceMode,
      persistedWorkspaceMode: persistedLayout.workspaceMode,
      presentationState,
      bootErrorText,
      fallback: !!fallback,
      fallbackSub,
      rigCanvas: rigCanvas ? { w: rigCanvas.width, h: rigCanvas.height, cw: rigCanvas.clientWidth, ch: rigCanvas.clientHeight } : null,
      canvases,
      oscLoader: document.querySelectorAll('.osc-boot-loading').length,
      sketchLoader: document.querySelectorAll('.fs01-sketch-suspense').length,
    };
  };
  const recordState = (t) => {
    hookTauriInvoke();
    const s = snap();
    const key = JSON.stringify(s);
    if (key === state.lastStateKey) return;
    state.lastStateKey = key;
    state.stateChanges.push(Object.assign({ t }, s));
    if (state.stateChanges.length > 600) state.stateChanges.splice(0, 100);
  };
  recordState(now());
  push('agent-installed');
  document.addEventListener('DOMContentLoaded', () => { hookTauriInvoke(); push('DOMContentLoaded'); });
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
        if (TRACKED_MARKS.has(entry.name) && state.marksByName[entry.name] == null) {
          state.marksByName[entry.name] = entry.startTime;
        }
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
