#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCanvas2dUploadProbeScript,
  launchCdpSession,
  probeGpuDiagnostics,
  waitForBootMilestones,
} from './lib/cdp.mjs';
import {
  browserGate,
  createWatchdog,
  getChromeCliVersion,
  sleep,
} from './lib/chrome.mjs';
import {
  assert,
  collectHostMetadata,
  createGateRecorder,
  detectEnvironmentThrottling,
  finalizeGateReport,
  percentile,
} from './lib/gate-report.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-workbench-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

async function navigateAndWait(cdp, url, waitForAppReady = false, { clearCache = true, timeoutMs = 60000 } = {}) {
  if (clearCache) {
    await cdp.send('Network.clearBrowserCache');
  }
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(150);
  await cdp.send('Page.navigate', { url });
  return waitForBootMilestones(cdp, { waitForAppReady, timeoutMs, pollMs: 30 });
}

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);
  assert(existsSync(join(DIST_DIR, 'assets/manifest.v1.json')), 'R2 manifest missing in apps/web/dist/assets');

  const chromePath = browserGate('verify-r4-workbench');
  const watchdog = createWatchdog({ label: 'verify-r4-workbench' });
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
  const { cliVersion } = getChromeCliVersion(chromePath);

  let server = null;
  let cdp = null;
  let report = null;
  const serverState = { cacheEnabled: false };
  try {
    server = await startStaticServer(DIST_DIR, {
      cacheFiles: true,
      cacheControl: (pathname) => (
        serverState.cacheEnabled
          ? (pathname.startsWith('/assets/') ? 'public, max-age=3600, immutable' : 'public, max-age=60')
          : 'no-store'
      ),
    });
    server.state = serverState;
    cdp = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-r4-workbench-',
      width: 1440,
      height: 900,
      gpuMode: 'webgpu-auto',
      disableCache: true,
      autoAttachWorkers: true,
      initScript: buildCanvas2dUploadProbeScript({
        globalName: '__FS01_R4_PROBE__',
        trackLongTasks: false,
      }),
      cleanups: watchdog.cleanups,
    });

    report = {
    ok: false,
    startedAt: new Date().toISOString(),
    metadata,
    browser: {
      binary: chromePath,
      cliVersion,
    },
    gpu: null,
    coldBoot: null,
    warmReload: null,
    telemetryParity: null,
    telemetryPerf: null,
    checks: [],
    pageErrors: [],
    consoleErrors: [],
    workerErrors: [],
    logErrors: [],
    networkErrors: [],
    httpErrors: [],
    serverErrors: [],
  };

    Object.assign(report.browser, await cdp.send('Browser.getVersion'));

    // 1. Two-tier cold boot milestone verification (R4-G02 / R4-F25 / R4-F43):
    // 1 untimed primer navigation + 20 clean cold loads (true 95th percentile nearest-rank, <= 220 ms).
    await navigateAndWait(cdp, server.origin + '/', false, { clearCache: true });

    const COLD_ROUNDS = 20;
    const shellReadySamples = [];
    let appReadyMs = null;
    let deferredNoHwGpu = false;
    let activeBackend = null;
    let transportMode = null;
    let gpuAdapterInfo = null;

    for (let i = 0; i < COLD_ROUNDS; i += 1) {
      const waitApp = i === COLD_ROUNDS - 1;
      const boot = await navigateAndWait(cdp, server.origin + '/', waitApp, { clearCache: true });
      shellReadySamples.push(boot.shellReadyMs);
      if (waitApp) {
        appReadyMs = boot.appReadyMs;
        deferredNoHwGpu = Boolean(boot.deferredNoHwGpu);
        activeBackend = boot.backend;
        transportMode = boot.transport;
        gpuAdapterInfo = boot.gpuAdapterInfo ?? null;
      }
    }

    const gpuDiag = await probeGpuDiagnostics(cdp, { includeWebGpu: true });

    report.gpu = {
      backend: activeBackend,
      deferredNoHwGpu,
      gpuAdapterInfo: gpuAdapterInfo || gpuDiag.webgpuAdapter,
      webglVendor: gpuDiag.webglVendor,
      webglRenderer: gpuDiag.webglRenderer,
    };
    report.metadata.throttling = detectEnvironmentThrottling(report.gpu);

    const shellP95 = percentile(shellReadySamples, 0.95);
    const shellMedian = percentile(shellReadySamples, 0.5);
    const shellMax = Math.max(...shellReadySamples);
    report.coldBoot = {
      rounds: COLD_ROUNDS,
      samplesMs: shellReadySamples.map((v) => Number(v.toFixed(2))),
      shellReadyMedianMs: Number(shellMedian.toFixed(2)),
      shellReadyP95Ms: Number(shellP95.toFixed(2)),
      shellReadyMaxMs: Number(shellMax.toFixed(2)),
      shellReadyRefMs: 220,
      shellReadyWithinRef: shellP95 <= 220,
      appReadyMs: appReadyMs !== null ? Number(appReadyMs.toFixed(2)) : null,
      appReadyRefMs: 600,
      appReadyWithinRef: appReadyMs !== null && (deferredNoHwGpu || appReadyMs <= 600),
      telemetryReportOnly: true,
      deferredNoHwGpu,
      backend: activeBackend,
      transport: transportMode,
      gpuAdapterInfo: report.gpu.gpuAdapterInfo,
    };
    console.log(
      `[telemetry] boot cold-load (non-blocking in v0.9.0): shell p95=${report.coldBoot.shellReadyP95Ms}ms (ref 220ms), app=${report.coldBoot.appReadyMs}ms (ref 600ms, deferredNoHwGpu=${deferredNoHwGpu})`,
    );
    recordCheck(
      'boot/fs01-shell-ready-observed',
      shellReadySamples.length === COLD_ROUNDS && Number.isFinite(shellP95),
      report.coldBoot,
    );
    recordCheck('boot/fs01-app-ready-observed', appReadyMs !== null && Number.isFinite(appReadyMs), {
      appReadyMs: report.coldBoot.appReadyMs,
      refMs: 600,
      withinRef: report.coldBoot.appReadyWithinRef,
      telemetryReportOnly: true,
      deferredNoHwGpu,
      backend: activeBackend,
      status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'TELEMETRY_REPORT_ONLY',
    });

    // Startup isolation + zero Canvas2D 3D upload + startup getContext('2d') === 0 check (R4-F23).
    const startupIsolation = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKBENCH__.store.transportMode(),
      backend: window.__FS01_WORKBENCH__.store.activeBackend(),
      probe: window.__FS01_R4_PROBE__.snapshot(),
    })`);
    recordCheck(
      'runtime/crossOriginIsolated-shared',
      startupIsolation.crossOriginIsolated && startupIsolation.transport === 'shared',
      {
        crossOriginIsolated: startupIsolation.crossOriginIsolated,
        transport: startupIsolation.transport,
        backend: startupIsolation.backend,
      },
    );
    recordCheck(
      'renderer/startup-canvas2d-3d-uploads-zero',
      startupIsolation.probe.canvas2dTextureUploads === 0
        && startupIsolation.probe.nonExemptCanvas2dContexts === 0
        && startupIsolation.probe.offscreen2dContexts === 0
        && startupIsolation.probe.canvas2dImageBitmaps === 0,
      startupIsolation.probe,
    );

    // 1b. §13 Warm-cache reload check (<= 250 ms on HW GPU, R4-F25).
    // Navigate via about:blank (clearCache: false) so the previous SwiftShader WebGPU context
    // unloads cleanly without blocking the main thread while keeping the entire HTTP cache warm.
    server.state.cacheEnabled = true;
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    const warmBoot = await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    const warmDeferred = Boolean(warmBoot.deferredNoHwGpu);
    report.warmReload = {
      shellReadyMs: Number(warmBoot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(warmBoot.appReadyMs.toFixed(2)),
      shellRefMs: 220,
      appRefMs: 250,
      withinRef: warmBoot.shellReadyMs <= 220 && (warmDeferred || warmBoot.appReadyMs <= 250),
      telemetryReportOnly: true,
      deferredNoHwGpu: warmDeferred,
      backend: warmBoot.backend,
      status: warmDeferred ? 'DEFERRED_NO_HW_GPU' : 'TELEMETRY_REPORT_ONLY',
    };
    console.log(
      `[telemetry] boot warm-reload (non-blocking in v0.9.0): shell=${report.warmReload.shellReadyMs}ms (ref 220ms), app=${report.warmReload.appReadyMs}ms (ref 250ms)`,
    );
    recordCheck(
      'boot/fs01-warm-reload-observed',
      Number.isFinite(warmBoot.shellReadyMs) && Number.isFinite(warmBoot.appReadyMs),
      report.warmReload,
    );
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    server.state.cacheEnabled = false;

    // 2a. Real WASM telemetry DOM-vs-WASM ground-truth parity (R4-F05 / R4-F01 regression guard!).
    // Frozen Contract v5.3 offsets:
    //   body_pos=5 (+1 -> y), vel_road=12 (vx=12, vz=14), omega_body=15 (+1 -> yawRate rad/s),
    //   ride_height_mm=20 (F=20, R=21), normal_load=106 (FL..RR=106..109),
    //   aero_downforce_n=142, aero_drag_n=143;
    //   ext.euler_deg=6 (roll=6, pitch=7, yaw=8).
    const parityCheck = await cdp.evaluate(`(async () => {
      const wb = window.__FS01_WORKBENCH__;
      const store = wb.store;
      if (typeof wb.getLatestFrameBuffers !== 'function') {
        return { ok: false, reason: 'window.__FS01_WORKBENCH__.getLatestFrameBuffers missing' };
      }
      store.setRightPanelOpen(true);
      await store.updateView({ units: 'N' });
      await store.resetAllDefaults();
      await store.pause();
      await new Promise((r) => setTimeout(r, 80));
      store.pullLatestFrame(true);
      await new Promise((r) => setTimeout(r, 40));

      const parseNum = (id) => {
        const txt = (document.getElementById(id)?.textContent || '')
          .replace(/\\u2212/g, '-')
          .replace(/,/g, '')
          .trim();
        const m = /[+-]?\\d+(?:\\.\\d+)?/.exec(txt);
        return m ? Number(m[0]) : NaN;
      };

      const checkFrame = (label, requireYawPitchDivergence = false) => {
        const fb = wb.getLatestFrameBuffers();
        if (!fb || fb.core.length !== 144 || fb.extension.length !== 30) {
          return { ok: false, label, reason: 'invalid frame buffers' };
        }
        const c = fb.core;
        const e = fb.extension;
        const wasm = {
          heaveMm: c[6] * 1000,
          rollDeg: e[6],
          pitchDeg: e[7],
          yawDeg: e[8],
          yawRateDeg: c[16] * (180 / Math.PI),
          rhF: c[20],
          rhR: c[21],
          loads: [c[106], c[107], c[108], c[109]],
          speedKph: Math.hypot(c[12], c[14]) * 3.6,
          downforceN: c[142],
          dragN: c[143],
        };
        const dom = {
          heaveMm: parseNum('dynHeave'),
          rollDeg: parseNum('dynRoll'),
          pitchDeg: parseNum('dynPitch'),
          yawRateDeg: parseNum('dynYawRate'),
          rhF: parseNum('dynRhF'),
          rhR: parseNum('dynRhR'),
          loads: [parseNum('loadFL'), parseNum('loadFR'), parseNum('loadRL'), parseNum('loadRR')],
          speedKph: parseNum('dynSpeedKph'),
          downforceN: parseNum('dynAeroDown'),
          dragN: parseNum('dynAeroDrag'),
        };
        const diffs = {
          heaveMm: Math.abs(dom.heaveMm - wasm.heaveMm),
          rollDeg: Math.abs(dom.rollDeg - wasm.rollDeg),
          pitchDeg: Math.abs(dom.pitchDeg - wasm.pitchDeg),
          yawRateDeg: Math.abs(dom.yawRateDeg - wasm.yawRateDeg),
          rhF: Math.abs(dom.rhF - wasm.rhF),
          rhR: Math.abs(dom.rhR - wasm.rhR),
          loadsMax: Math.max(...dom.loads.map((v, i) => Math.abs(v - wasm.loads[i]))),
          speedKph: Math.abs(dom.speedKph - wasm.speedKph),
          downforceN: Math.abs(dom.downforceN - wasm.downforceN),
          dragN: Math.abs(dom.dragN - wasm.dragN),
        };
        const yawPitchGap = Math.abs(wasm.yawDeg - wasm.pitchDeg);
        const pitchNotYaw = !requireYawPitchDivergence
          || (yawPitchGap > 0.25 && Math.abs(dom.pitchDeg - wasm.yawDeg) > 0.15);
        const ok = Object.values(diffs).every((d) => Number.isFinite(d))
          && diffs.heaveMm <= 0.15
          && diffs.rollDeg <= 0.02
          && diffs.pitchDeg <= 0.02
          && diffs.yawRateDeg <= 0.15
          && diffs.rhF <= 0.15
          && diffs.rhR <= 0.15
          && diffs.loadsMax <= 1.5
          && diffs.speedKph <= 0.15
          && diffs.downforceN <= 1.5
          && diffs.dragN <= 1.5
          && pitchNotYaw;
        return { ok, label, wasm, dom, diffs, yawPitchGap: Number(yawPitchGap.toFixed(3)), pitchNotYaw };
      };

      const staticCheck = checkFrame('static-rest', false);
      const staticHeaveNotMinus300 = Math.abs(staticCheck.dom?.heaveMm ?? -999) < 25;

      // Dynamic maneuver 1: stepSteer (generates non-zero yaw != pitch, roll, yawRate, lateral load transfer)
      await store.triggerExcitationPreset('stepSteer');
      await store.pause();
      for (let i = 0; i < 65; i += 1) {
        await store.stepFrame('forward');
      }
      store.pullLatestFrame(true);
      await new Promise((r) => setTimeout(r, 40));
      const steerCheck = checkFrame('stepSteer-650ms', true);

      // Dynamic maneuver 2: heavyBrake (generates strong braking pitch, dive heave, front load transfer, aero)
      await store.triggerExcitationPreset('heavyBrake');
      await store.pause();
      for (let i = 0; i < 50; i += 1) {
        await store.stepFrame('forward');
      }
      store.pullLatestFrame(true);
      await new Promise((r) => setTimeout(r, 40));
      const brakeCheck = checkFrame('heavyBrake-500ms', false);

      await store.resetAllDefaults();
      return {
        ok: staticCheck.ok && staticHeaveNotMinus300 && steerCheck.ok && brakeCheck.ok,
        staticHeaveNotMinus300,
        staticCheck,
        steerCheck,
        brakeCheck,
      };
    })()`);
    report.telemetryParity = parityCheck;
    recordCheck('e2e/telemetry-dom-matches-wasm-ground-truth', parityCheck.ok, {
      staticHeaveNotMinus300: parityCheck.staticHeaveNotMinus300,
      staticOk: parityCheck.staticCheck?.ok,
      steerOk: parityCheck.steerCheck?.ok,
      steerPitchDom: parityCheck.steerCheck?.dom?.pitchDeg,
      steerPitchWasm: parityCheck.steerCheck?.wasm?.pitchDeg,
      steerYawWasm: parityCheck.steerCheck?.wasm?.yawDeg,
      steerYawPitchGap: parityCheck.steerCheck?.yawPitchGap,
      brakeOk: parityCheck.brakeCheck?.ok,
      brakeHeaveDom: parityCheck.brakeCheck?.dom?.heaveMm,
      brakePitchDom: parityCheck.brakeCheck?.dom?.pitchDeg,
    });

    // 2b. Real WASM-driven pure main-thread telemetry Signal sync timing (R4-F05 + R4-F12):
    // Harvest 330 genuine consecutive WASM (core, ext) frames across dynamic maneuvers
    // (heavyBrake + stepSteer + kerbStrike), verify multi-channel dynamism, then measure 30 warmup + 300 real frames.
    const telemetryPerf = await cdp.evaluate(`(async () => {
      const wb = window.__FS01_WORKBENCH__;
      const store = wb.store;
      store.setRightPanelOpen(true);

      const harvested = [];
      const presets = ['heavyBrake', 'stepSteer', 'kerbStrike'];
      for (const presetId of presets) {
        await store.triggerExcitationPreset(presetId);
        await store.pause();
        for (let i = 0; i < 110; i += 1) {
          await store.stepFrame('forward');
          const fb = wb.getLatestFrameBuffers();
          if (fb && fb.core.length === 144 && fb.extension.length === 30) {
            harvested.push({
              frameSeq: fb.frameSeq,
              simTime: fb.simTime,
              core: Float64Array.from(fb.core),
              extension: Float64Array.from(fb.extension),
            });
          }
        }
      }

      // Count how many distinct core + extension channels actually varied across harvested real WASM frames.
      let variedCore = 0;
      for (let idx = 0; idx < 144; idx += 1) {
        let minV = Infinity, maxV = -Infinity;
        for (const f of harvested) {
          const v = f.core[idx];
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        if (Number.isFinite(minV) && Number.isFinite(maxV) && (maxV - minV) > 1e-9) variedCore += 1;
      }
      let variedExt = 0;
      for (let idx = 0; idx < 30; idx += 1) {
        let minV = Infinity, maxV = -Infinity;
        for (const f of harvested) {
          const v = f.extension[idx];
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        if (Number.isFinite(minV) && Number.isFinite(maxV) && (maxV - minV) > 1e-9) variedExt += 1;
      }

      // Clear prior telemetry timing records via R4-F12 reset hook, then replay the 330 genuine WASM frames.
      if (typeof wb.resetTelemetryTiming === 'function') {
        wb.resetTelemetryTiming();
      } else {
        performance.clearMarks('fs01-ui-telemetry-start');
        performance.clearMarks('fs01-ui-telemetry-end');
        performance.clearMeasures('fs01-ui-telemetry');
      }

      for (let i = 0; i < harvested.length; i += 1) {
        const f = harvested[i];
        store.syncTelemetryFromBuffers(f.core, f.extension, f.frameSeq, f.simTime);
        if (i % 25 === 24) await new Promise((r) => setTimeout(r, 0));
      }

      const measures = performance.getEntriesByName('fs01-ui-telemetry');
      const startMarksLeft = performance.getEntriesByName('fs01-ui-telemetry-start').length;
      const endMarksLeft = performance.getEntriesByName('fs01-ui-telemetry-end').length;
      const countBeforeIdle = measures.length;

      // R4-F12: verify paused idle does NOT keep appending 60 Hz telemetry marks/measures.
      await new Promise((r) => setTimeout(r, 220));
      const countAfterIdle = performance.getEntriesByName('fs01-ui-telemetry').length;

      const durations = measures.slice(30, 330).map((e) => e.duration);
      const sorted = [...durations].sort((a, b) => a - b);
      const pct = (f) => {
        if (!sorted.length) return 0;
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * f) - 1));
        return sorted[idx];
      };

      await store.resetAllDefaults();
      return {
        harvestedCount: harvested.length,
        variedCore,
        variedExt,
        sampleCount: durations.length,
        medianMs: Number(pct(0.5).toFixed(4)),
        p95Ms: Number(pct(0.95).toFixed(4)),
        p99Ms: Number(pct(0.99).toFixed(4)),
        maxMs: Number((sorted[sorted.length - 1] || 0).toFixed(4)),
        startMarksLeft,
        endMarksLeft,
        pausedIdleMeasureDelta: countAfterIdle - countBeforeIdle,
      };
    })()`);
    report.telemetryPerf = {
      ...telemetryPerf,
      medianRefMs: 0.15,
      p95RefMs: 0.35,
      medianWithinRef: telemetryPerf.medianMs <= 0.15,
      p95WithinRef: telemetryPerf.p95Ms <= 0.35,
      telemetryReportOnly: true,
    };
    console.log(
      `[telemetry] ui-telemetry-signal-sync (non-blocking timing in v0.9.0): median=${telemetryPerf.medianMs}ms (ref 0.15ms), p95=${telemetryPerf.p95Ms}ms (ref 0.35ms)`,
    );
    recordCheck(
      'perf/fs01-ui-telemetry-signal-sync',
      telemetryPerf.harvestedCount >= 330
        && telemetryPerf.variedCore >= 40
        && telemetryPerf.variedExt >= 10
        && telemetryPerf.sampleCount >= 300
        && telemetryPerf.startMarksLeft === 0
        && telemetryPerf.endMarksLeft === 0
        && telemetryPerf.pausedIdleMeasureDelta === 0,
      report.telemetryPerf,
    );

    // 3. CSS & composite storm hygiene: full '*' scan for zero backdrop-filter (R4-F26).
    const hygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.updateView({ showLabels: true });
      await new Promise((r) => setTimeout(r, 120));
      const banned = document.querySelectorAll('.scene-wash, .grain, feTurbulence').length;
      const allEls = [...document.querySelectorAll('*')];
      const badBlur = [];
      for (const el of allEls) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            badBlur.push({ tag: el.tagName, id: el.id, cls: String(el.className || ''), pseudo, backdropFilter: bf });
          }
        }
      }
      store.updateView({ showLabels: false });
      return { banned, checkedCount: allEls.length, badBlur };
    })()`);
    recordCheck('ui/zero-composite-blur-and-overlays', hygiene.banned === 0 && hygiene.badBlur.length === 0, hygiene);

    // 4. Interactive E2E: 6 playback rates.
    const rateCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const observed = [];
      for (const rate of [0.05, 0.1, 0.25, 0.5, 1, 2]) {
        const btn = document.querySelector('[data-playback-rate="' + rate + '"]');
        if (!btn) return { ok: false, missing: rate };
        btn.click();
        await new Promise((r) => setTimeout(r, 40));
        observed.push({ rate, actual: store.playbackRate(), active: btn.getAttribute('aria-pressed') });
      }
      document.querySelector('[data-playback-rate="1"]')?.click();
      await new Promise((r) => setTimeout(r, 30));
      return { ok: observed.every((o) => o.actual === o.rate && o.active === 'true'), observed };
    })()`);
    recordCheck('e2e/playback-rates-6', rateCheck.ok, rateCheck);

    // 5. Interactive E2E: pause & exact ±10 ms single step + replay restore (R4-F26 tightened tolerance).
    const stepCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      if (store.running()) {
        document.getElementById('btnTopSimToggle')?.click();
      }
      // Wait for pause & in-flight Worker step to settle completely before reading t0.
      const settleDeadline = Date.now() + 3000;
      let stableReads = 0;
      let prevT = store.telemetry.simTime();
      while (Date.now() < settleDeadline && stableReads < 3) {
        await new Promise((r) => setTimeout(r, 40));
        store.pullLatestFrame(true);
        const curT = store.telemetry.simTime();
        if (!store.running() && Math.abs(curT - prevT) < 1e-9) stableReads += 1;
        else stableReads = 0;
        prevT = curT;
      }
      const pausedOk = !store.running();
      const t0 = store.telemetry.simTime();
      const seq0 = store.telemetry.frameSeq();

      document.getElementById('btnTopStepForward')?.click();
      const fwdDeadline = Date.now() + 3000;
      while (Date.now() < fwdDeadline && store.telemetry.frameSeq() === seq0) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 50));
      const tFwd = store.telemetry.simTime();
      const seqFwd = store.telemetry.frameSeq();

      document.getElementById('btnTopStepBack')?.click();
      const backDeadline = Date.now() + 3000;
      while (Date.now() < backDeadline && (!store.replaySession() || store.telemetry.frameSeq() === seqFwd)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 50));
      const replayActive = Boolean(store.replaySession()) && Boolean(document.getElementById('topReplayBadge'));
      const tBack = store.telemetry.simTime();

      document.getElementById('btnTopReplayLive')?.click();
      const liveDeadline = Date.now() + 3000;
      while (Date.now() < liveDeadline && store.replaySession() !== null) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const exitedReplay = !store.replaySession();
      const dtFwdMs = Number(((tFwd - t0) * 1000).toFixed(3));
      const dtBackMs = Number(((tBack - tFwd) * 1000).toFixed(3));
      return {
        ok: pausedOk
          && Math.abs(dtFwdMs - 10.0) <= 0.5
          && replayActive
          && Math.abs(dtBackMs + 10.0) <= 0.5
          && exitedReplay,
        pausedOk, t0, tFwd, tBack, dtFwdMs, dtBackMs, replayActive, exitedReplay,
      };
    })()`);
    recordCheck('e2e/step-10ms-and-replay-badge', stepCheck.ok, stepCheck);

    // 6. Interactive E2E: slider + click numeric fine-edit + dblclick reset.
    const sliderCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      document.querySelector('[data-panel-tab="setup"]')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const outEl = document.getElementById('wheelRateFOut');
      const sliderEl = document.getElementById('wheelRateF');
      if (!outEl || !sliderEl) return { ok: false, reason: 'wheelRateF controls missing' };

      outEl.click();
      await new Promise((r) => setTimeout(r, 40));
      const numInput = document.querySelector('.inline-num-edit');
      if (!numInput) return { ok: false, reason: 'inline numeric editor did not open' };
      numInput.value = '222';
      numInput.dispatchEvent(new Event('input', { bubbles: true }));
      numInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const afterFineEdit = store.setup().wheelRateF;

      sliderEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const afterDblClick = store.setup().wheelRateF;

      return {
        ok: afterFineEdit === 222 && afterDblClick === 140,
        afterFineEdit,
        afterDblClick,
      };
    })()`);
    recordCheck('e2e/slider-fine-edit-and-dblclick-reset', sliderCheck.ok, sliderCheck);

    // 7. Interactive E2E: temporary preset override banner & non-destructive restore (+ R4-F11 isolation check).
    const tempPresetCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.updateSetup({ rideHeightF: 34 });
      document.querySelector('[data-panel-tab="condition"]')?.click();
      await new Promise((r) => setTimeout(r, 40));
      await store.triggerExcitationPreset('aeroHighSpeedKerb');
      await new Promise((r) => setTimeout(r, 80));
      const bannerVisible = Boolean(document.getElementById('presetOverrideBanner'));
      const duringRh = store.setup().rideHeightF;
      // Edit another setup field during tempPreset (R4-F11): must NOT leak temporary rideHeightF=24 into localStorage!
      await store.updateSetup({ aeroLevel: 68 });
      await new Promise((r) => setTimeout(r, 50));
      const persistedDuring = JSON.parse(localStorage.getItem('fs01.rig.setup.v3') || '{}')?.setup?.rideHeightF;
      document.getElementById('btnRestoreUserSetup')?.click();
      await new Promise((r) => setTimeout(r, 100));
      const afterRestoreRh = store.setup().rideHeightF;
      const bannerGone = !document.getElementById('presetOverrideBanner');
      return {
        ok: bannerVisible && duringRh === 24 && persistedDuring === 34 && afterRestoreRh === 34 && bannerGone,
        bannerVisible, duringRh, persistedDuring, afterRestoreRh, bannerGone,
      };
    })()`);
    recordCheck('e2e/temp-preset-non-destructive-restore', tempPresetCheck.ok, tempPresetCheck);

    // 8. Interactive E2E: JSON setup export & import round-trip.
    const jsonRoundTrip = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.updateSetup({ wheelRateF: 192, aeroLevel: 73 });
      const exported = store.exportSetupJson(false);
      await store.updateSetup({ wheelRateF: 111, aeroLevel: 40 });
      await store.importSetupJson(exported);
      return {
        ok: store.setup().wheelRateF === 192 && store.setup().aeroLevel === 73,
        wheelRateF: store.setup().wheelRateF,
        aeroLevel: store.setup().aeroLevel,
      };
    })()`);
    recordCheck('e2e/json-setup-export-import', jsonRoundTrip.ok, jsonRoundTrip);

    // 9. Interactive E2E: 30/30 self-test modal + Escape close.
    const selfTestCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.resetAllDefaults();
      document.getElementById('btnSelfTest')?.click();
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const rep = store.selfTestReport();
        if (rep && !store.selfTestLoading()) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const rep = store.selfTestReport();
      const modalOpen = Boolean(document.getElementById('selfTestModal'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const modalClosed = !document.getElementById('selfTestModal');
      return {
        ok: modalOpen && modalClosed && rep?.passed === 30 && rep?.total === 30 && rep?.allPass === true,
        modalOpen, modalClosed, passed: rep?.passed, total: rep?.total, allPass: rep?.allPass,
      };
    })()`);
    recordCheck('e2e/self-test-modal-30-of-30', selfTestCheck.ok, selfTestCheck);

    // 10. #kinematicsCanvas non-blank pixels check.
    const kinCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.setRightPanelOpen(true);
      await new Promise((r) => setTimeout(r, 120));
      const canvas = document.getElementById('kinematicsCanvas');
      if (!canvas) return { ok: false, reason: 'kinematicsCanvas missing' };
      const ctx = canvas.getContext('2d');
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonZeroAlpha = 0;
      let colorSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 0) nonZeroAlpha += 1;
        colorSum += data[i] + data[i + 1] + data[i + 2];
      }
      return {
        ok: canvas.width > 100 && canvas.height > 80 && nonZeroAlpha > 1000 && colorSum > 100000,
        width: canvas.width, height: canvas.height, nonZeroAlpha, colorSum,
      };
    })()`);
    recordCheck('e2e/kinematics-canvas-drawn', kinCheck.ok, kinCheck);

    // 11. On-demand exportScreenshot PNG (non-blank + PNG magic + zero 3D texture uploads).
    const posterCheck = await cdp.evaluate(`(async () => {
      const uploadsBefore = window.__FS01_R4_PROBE__.canvas2dTextureUploads;
      const res = await window.__FS01_WORKBENCH__.exportScreenshot(false);
      const buf = new Uint8Array(await res.blob.arrayBuffer());
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const bmp = await createImageBitmap(res.blob);
      const c = document.createElement('canvas');
      c.__fs01TestReadback = true;
      c.width = Math.min(256, bmp.width);
      c.height = Math.min(256, bmp.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
      const px = ctx.getImageData(0, 0, c.width, c.height).data;
      let minL = 255, maxL = 0;
      for (let i = 0; i < px.length; i += 4) {
        const l = (px[i] + px[i + 1] + px[i + 2]) / 3;
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }
      c.width = 0;
      c.height = 0;
      const uploadsAfter = window.__FS01_R4_PROBE__.canvas2dTextureUploads;
      return {
        ok: isPng && res.blob.type === 'image/png' && buf.byteLength > 4096 && (maxL - minL) > 25 && uploadsAfter === uploadsBefore,
        byteLength: buf.byteLength,
        width: res.width,
        height: res.height,
        lumaRange: Number((maxL - minL).toFixed(1)),
        uploadsBefore,
        uploadsAfter,
      };
    })()`);
    recordCheck('e2e/export-screenshot-non-blank-png', posterCheck.ok, posterCheck);

    // 12. Keyboard shortcuts + editable focus guard.
    const shortcutCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const runBefore = store.running();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
      const runAfterSpace = store.running();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const presetAfter2 = store.cameraPreset();

      const xrayBefore = store.view().xray;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const xrayAfter = store.view().xray;

      const tmpInput = document.createElement('input');
      document.body.appendChild(tmpInput);
      tmpInput.focus();
      const runBeforeFocused = store.running();
      tmpInput.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const runAfterFocused = store.running();
      tmpInput.remove();

      return {
        ok: runAfterSpace !== runBefore && presetAfter2 === 'side' && xrayAfter !== xrayBefore && runAfterFocused === runBeforeFocused,
        runBefore, runAfterSpace, presetAfter2, xrayBefore, xrayAfter, runBeforeFocused, runAfterFocused,
      };
    })()`);
    recordCheck('e2e/keyboard-shortcuts-and-input-guard', shortcutCheck.ok, shortcutCheck);

    // 13. Responsive layouts via REAL window.resize (NO manual store.updateViewportWidth, R4-F26!).
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 720, deviceScaleFactor: 1, mobile: false,
    });
    const resp1280 = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      // Wait for Chromium's real window.resize event after setDeviceMetricsOverride (SwiftShader rAF can take ~1.5 s).
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && store.viewportWidth() !== 1280) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      const innerWidth = window.innerWidth;
      const storeWidth = store.viewportWidth();
      store.setLeftPanelOpen(true);
      await new Promise((r) => setTimeout(r, 40));
      const stateA = { left: store.leftPanelOpen(), right: store.rightPanelOpen() };
      document.getElementById('btnToggleTelemetry')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const stateB = { left: store.leftPanelOpen(), right: store.rightPanelOpen() };
      document.getElementById('btnToggleControls')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const stateC = { left: store.leftPanelOpen(), right: store.rightPanelOpen() };
      return {
        ok: innerWidth === 1280 && storeWidth === 1280
          && stateA.left && !stateA.right
          && !stateB.left && stateB.right
          && stateC.left && !stateC.right,
        innerWidth, storeWidth, stateA, stateB, stateC,
      };
    })()`);
    recordCheck('e2e/responsive-1280px-exclusive-panels', resp1280.ok, resp1280);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 800, height: 720, deviceScaleFactor: 1, mobile: true,
    });
    const respMobile = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && store.viewportWidth() !== 800) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      const innerWidth = window.innerWidth;
      const storeWidth = store.viewportWidth();
      document.getElementById('btnToggleControls')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const leftDrawer = store.isMobileLayout() && store.mobileDrawerOpen() && store.mobileDrawerSide() === 'left';
      document.getElementById('btnToggleTelemetry')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const rightDrawer = store.mobileDrawerOpen() && store.mobileDrawerSide() === 'right';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const closed = !store.mobileDrawerOpen();
      return {
        ok: innerWidth === 800 && storeWidth === 800 && leftDrawer && rightDrawer && closed,
        innerWidth, storeWidth, leftDrawer, rightDrawer, closed,
      };
    })()`);
    recordCheck('e2e/responsive-980px-mobile-drawer', respMobile.ok, respMobile);

    await cdp.send('Emulation.clearDeviceMetricsOverride');

    // Full-lifecycle Canvas2D upload re-check after ALL interactive phases (R4-F23).
    const postInteractiveProbe = await cdp.evaluate(`window.__FS01_R4_PROBE__.snapshot()`);
    recordCheck(
      'renderer/post-interactive-canvas2d-3d-uploads-zero',
      postInteractiveProbe.canvas2dTextureUploads === 0,
      postInteractiveProbe,
    );

    // 14. localStorage v2 -> v3 migration across real reload.
    await cdp.evaluate(`(() => {
      localStorage.clear();
      localStorage.setItem('fs01.rig.setup.v2', JSON.stringify({
        schemaVersion: 2, appVersion: '0.8.0',
        spec: { chassisPreset: 'modern' },
        setup: { wheelRateF: 205, tireCompound: 'C5' },
      }));
      localStorage.setItem('fs01.rig.condition.v2', JSON.stringify({
        venue: 'provingGround', regime: 'cruise', friction: 1.25, speedKph: 190,
      }));
      localStorage.setItem('fs01.rig.view.v2', JSON.stringify({
        units: 'kg', playbackRate: 0.5, xray: true,
      }));
    })()`);
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: true });
    const migrationCheck = await cdp.evaluate(`(() => {
      const store = window.__FS01_WORKBENCH__.store;
      return {
        wheelRateF: store.setup().wheelRateF,
        tireCompound: store.setup().tireCompound,
        surfaceGrip: store.condition().surfaceGrip,
        speedKph: store.condition().speedKph,
        units: store.view().units,
        playbackRate: store.playbackRate(),
        v3SetupExists: Boolean(localStorage.getItem('fs01.rig.setup.v3')),
        v3CondExists: Boolean(localStorage.getItem('fs01.rig.condition.v3')),
        v3ViewExists: Boolean(localStorage.getItem('fs01.rig.view.v3')),
        v2Preserved: Boolean(localStorage.getItem('fs01.rig.setup.v2'))
          && Boolean(localStorage.getItem('fs01.rig.condition.v2'))
          && Boolean(localStorage.getItem('fs01.rig.view.v2')),
        issues: store.migrationIssues(),
        probe: window.__FS01_R4_PROBE__.snapshot(),
      };
    })()`);
    recordCheck(
      'e2e/localStorage-v2-to-v3-migration',
      migrationCheck.wheelRateF === 205
        && migrationCheck.tireCompound === 'C5'
        && migrationCheck.surfaceGrip === 1.25
        && migrationCheck.speedKph === 190
        && migrationCheck.units === 'kg'
        && migrationCheck.playbackRate === 0.5
        && migrationCheck.v3SetupExists
        && migrationCheck.v3CondExists
        && migrationCheck.v3ViewExists
        && migrationCheck.v2Preserved
        && migrationCheck.issues.length === 0,
      migrationCheck,
    );

    // Final end-of-run Canvas2D check after migration reload (R4-F23).
    recordCheck(
      'renderer/end-of-run-canvas2d-3d-uploads-zero',
      migrationCheck.probe.canvas2dTextureUploads === 0
        && migrationCheck.probe.nonExemptCanvas2dContexts === 0
        && migrationCheck.probe.offscreen2dContexts === 0,
      migrationCheck.probe,
    );

    recordCheck(
      'runtime/zero-page-worker-log-network-errors',
      cdp.pageErrors.length === 0
        && cdp.consoleErrors.length === 0
        && cdp.workerErrors.length === 0
        && cdp.logErrors.length === 0
        && cdp.networkErrors.length === 0
        && cdp.httpErrors.length === 0
        && server.serverErrors.length === 0,
      {
        pageErrors: cdp.pageErrors,
        consoleErrors: cdp.consoleErrors,
        workerErrors: cdp.workerErrors,
        logErrors: cdp.logErrors,
        networkErrors: cdp.networkErrors,
        httpErrors: cdp.httpErrors,
        serverErrors: server.serverErrors,
      },
    );

    report.checks = checks;
    report.pageErrors = cdp.pageErrors;
    report.consoleErrors = cdp.consoleErrors;
    report.workerErrors = cdp.workerErrors;
    report.logErrors = cdp.logErrors;
    report.networkErrors = cdp.networkErrors;
    report.httpErrors = cdp.httpErrors;
    report.serverErrors = server.serverErrors;
    report.ok = checks.every((c) => c.ok);
  } finally {
    watchdog.cancel();
    if (cdp) await cdp.close();
    if (server) await server.close();
  }

  await finalizeGateReport({
    reportPath: REPORT_PATH,
    report,
    label: 'R4-1 Workbench Verification',
    checks,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
