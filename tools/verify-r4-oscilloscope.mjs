#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildBusinessWorkerProbeScript,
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
} from './lib/gate-report.mjs';
import { resolveR4DistDir } from './lib/r4-dist-dir.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolveR4DistDir(ROOT, process.env);
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-oscilloscope-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

async function sampleLongTaskTimeline(cdp, settleMs = 60) {
  if (settleMs > 0) {
    await sleep(settleMs);
  }
  return cdp.evaluate(`(() => {
    const snap = window.__FS01_R42_PROBE__.snapshot();
    const tasks = Array.isArray(snap.longTasks) ? snap.longTasks : [];
    return {
      supported: snap.longTaskObserverSupported === true,
      error: snap.longTaskObserverError ?? null,
      count: tasks.length,
      tasks,
    };
  })()`);
}

function scaleLongTaskBudget(budget, scale = 1) {
  if (scale === 1) return budget;
  return {
    maxCount: budget.maxCount,
    maxSingleMs: budget.maxSingleMs > 0 ? Math.round(budget.maxSingleMs * scale) : 0,
    maxTotalMs: budget.maxTotalMs > 0 ? Math.round(budget.maxTotalMs * scale) : 0,
  };
}

function summarizeLongTaskSegment(allTasks, startIdx, endIdx, budget, durationScale = 1) {
  const effectiveBudget = scaleLongTaskBudget(budget, durationScale);
  const tasks = allTasks.slice(startIdx, endIdx);
  const maxDurationMs = Number(
    tasks.reduce((max, item) => Math.max(max, Number(item?.duration) || 0), 0).toFixed(2),
  );
  const totalDurationMs = Number(
    tasks.reduce((sum, item) => sum + (Number(item?.duration) || 0), 0).toFixed(2),
  );
  const monotonic = endIdx >= startIdx;
  const ok = monotonic
    && tasks.length <= effectiveBudget.maxCount
    && maxDurationMs <= effectiveBudget.maxSingleMs
    && totalDurationMs <= effectiveBudget.maxTotalMs;
  return {
    ok,
    startIdx,
    endIdx,
    count: tasks.length,
    maxDurationMs,
    totalDurationMs,
    budget: effectiveBudget,
    tasks,
  };
}

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);

  const chromePath = browserGate('verify-r4-oscilloscope');
  const watchdog = createWatchdog({ label: 'verify-r4-oscilloscope' });
  const ciCpuScale = (process.env.CI === 'true' || process.env.CI === '1') ? 1.8 : 1;
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
  metadata.ciCpuScale = ciCpuScale;
  const { cliVersion } = getChromeCliVersion(chromePath);

  let server = null;
  let cdp = null;
  let report = null;
  try {
    server = await startStaticServer(DIST_DIR, { cacheFiles: true, cacheControl: 'no-store' });
    cdp = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-r4-osc-',
      width: 1440,
      height: 900,
      gpuMode: 'webgpu-auto',
      disableCache: true,
      autoAttachWorkers: true,
      initScript: [
        buildCanvas2dUploadProbeScript({
          globalName: '__FS01_R42_PROBE__',
          trackLongTasks: true,
        }),
        buildBusinessWorkerProbeScript(),
      ],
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
      boot: null,
      presetCompare: null,
      compareFocusReplayRoundTrip: null,
      stressPerf: null,
      replayRoundTrip: null,
      interactiveLongTasks: null,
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

    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const boot = await waitForBootMilestones(cdp, { waitForAppReady: true, timeoutMs: 60000, pollMs: 50 });
    report.boot = boot;

    const gpuDiag = await probeGpuDiagnostics(cdp, { includeWebGpu: false });
    report.gpu = {
      backend: boot.backend ?? null,
      deferredNoHwGpu: Boolean(boot.deferredNoHwGpu),
      gpuAdapterInfo: boot.gpuAdapterInfo ?? null,
      webglRenderer: gpuDiag.webglRenderer,
    };
    report.metadata.throttling = detectEnvironmentThrottling(report.gpu);

    const initEnv = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKSTATION__.store.transportMode(),
      backend: window.__FS01_WORKSTATION__.store.viewport.activeBackend(),
      probe: window.__FS01_R42_PROBE__.snapshot(),
      workers: window.__FS01_WORKER_PROBE__?.snapshot?.() ?? null,
    })`);
    recordCheck(
      'runtime/direct-wasm-no-coop-zero-business-workers-and-zero-3d-canvas2d',
      initEnv.crossOriginIsolated === false
        && initEnv.transport === 'direct-wasm'
        && initEnv.workers?.businessCreated === 0
        && initEnv.workers?.unattributedBlobCreated === 0
        && initEnv.workers?.poolWithinLimit === true
        && initEnv.probe.canvas2dTextureUploads === 0
        && initEnv.probe.nonExemptCanvas2dContexts === 0
        && initEnv.probe.oscilloscope2dFallbackContexts === 0
        && initEnv.probe.offscreen2dContexts === 0
        && initEnv.probe.canvas2dImageBitmaps === 0,
      initEnv,
    );
    const longTaskAfterBoot = await sampleLongTaskTimeline(cdp, 60);

    const liveStream = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      const excPresets = store.excitationTabs.presets();
      if (excPresets[0]) {
        store.excitationTabs.applyPreset(excPresets[0].id);
      }
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('liveStream waitSolved timed out after 20000ms');
      }
      osc.renderFrame();
      const series = window.__FS01_OSC__.getActiveSeries();
      const laneCanvases = document.querySelectorAll('#oscLanesWrap [data-lane-canvas]').length;
      const perf = window.__FS01_OSC__.getPerfStats();
      const perLaneStats = Object.values(perf.multiLane.perLane || {});
      const allLanesWebgl2 = perLaneStats.length === laneCanvases
        && perLaneStats.every((s) => s && s.backend === 'webgl2');
      const termText = document.getElementById('oscTerminationStatus')?.textContent?.trim() ?? '';
      return {
        ok: laneCanvases >= 2
          && store.physics.mode() === 'dynamic'
          && Boolean(series && series.sampleStride === 87 && series.sampleCount >= 20)
          && osc.sampleCount() >= 20
          && perf.multiLane.laneCount === laneCanvases
          && allLanesWebgl2
          && perf.friction?.backend === 'webgl2'
          && termText.length > 0,
        laneCanvases,
        episodeMode: store.physics.mode(),
        sampleStride: series?.sampleStride ?? null,
        sampleCount: osc.sampleCount(),
        terminationKind: series?.terminationKind ?? null,
        settlingTimeS: series?.settlingTimeS ?? null,
        termText,
        laneCount: perf.multiLane.laneCount,
        allLanesWebgl2,
        frictionBackend: perf.friction?.backend ?? null,
      };
    })()`);
    recordCheck('osc/live-100hz-87f64-multilane-webgl2-endogenous-settling', liveStream.ok, liveStream);

    const lanesAndStateSpace = await cdp.evaluate(`(async () => {
      const osc = window.__FS01_OSC__.controller;
      const countCanvasNonBgPixels = (canvasEl) => {
        if (!canvasEl || canvasEl.width <= 0 || canvasEl.height <= 0) return 0;
        const gl = canvasEl.getContext('webgl2');
        if (!gl) return 0;
        const pixels = new Uint8Array(canvasEl.width * canvasEl.height * 4);
        gl.readPixels(0, 0, canvasEl.width, canvasEl.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        let nonBg = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 24 || pixels[i + 1] > 28 || pixels[i + 2] > 34) nonBg += 1;
        }
        return nonBg;
      };
      const initialCount = osc.lanes().length;
      while (osc.lanes().length < 6) {
        document.getElementById('btnAddOscLane')?.click();
        await new Promise((r) => setTimeout(r, 30));
      }
      const maxCount = osc.lanes().length;
      const addDisabledAt6 = Boolean(document.getElementById('btnAddOscLane')?.disabled);

      document.getElementById('btnViewGG')?.click();
      await new Promise((r) => setTimeout(r, 80));
      osc.renderFrame();
      const ggCanvasEl = document.getElementById('oscGgCanvas');
      const ggNonBgPixels = countCanvasNonBgPixels(ggCanvasEl);
      const ggPerf = window.__FS01_OSC__.getPerfStats().gg;
      const ggRenderCount = ggPerf?.renderCount ?? 0;

      document.getElementById('btnViewFriction')?.click();
      await new Promise((r) => setTimeout(r, 80));
      osc.renderFrame();
      const fricCanvasEl = document.getElementById('oscFrictionCanvas');
      const fricNonBgPixels = countCanvasNonBgPixels(fricCanvasEl);
      const fricPerf = window.__FS01_OSC__.getPerfStats().friction;
      const fricRenderCount = fricPerf?.renderCount ?? 0;
      const fricState = osc.frictionState();

      while (osc.lanes().length > 3) {
        const last = osc.lanes()[osc.lanes().length - 1];
        osc.removeLane(last.id);
      }

      return {
        ok: initialCount >= 2
          && maxCount === 6
          && addDisabledAt6
          && Boolean(ggCanvasEl)
          && ggPerf?.backend === 'webgl2'
          && ggRenderCount > 0
          && ggNonBgPixels > 0
          && Boolean(fricCanvasEl)
          && fricPerf?.backend === 'webgl2'
          && fricRenderCount > 0
          && fricNonBgPixels > 0
          && Boolean(fricState && fricState.corners.length === 4),
        initialCount,
        maxCount,
        addDisabledAt6,
        ggBackend: ggPerf?.backend ?? null,
        ggRenderCount,
        ggNonBgPixels,
        ggCpuP95Ms: ggPerf ? Number(ggPerf.cpuMs.p95.toFixed(3)) : null,
        ggSize: ggCanvasEl ? { w: ggCanvasEl.width, h: ggCanvasEl.height } : null,
        frictionBackend: fricPerf?.backend ?? null,
        frictionRenderCount: fricRenderCount,
        frictionNonBgPixels: fricNonBgPixels,
        frictionCpuP95Ms: fricPerf ? Number(fricPerf.cpuMs.p95.toFixed(3)) : null,
        frictionSize: fricCanvasEl ? { w: fricCanvasEl.width, h: fricCanvasEl.height } : null,
        fricCorners: fricState?.corners?.length ?? 0,
      };
    })()`);
    recordCheck('osc/6-lane-stack-and-friction-gg-statespace', lanesAndStateSpace.ok, lanesAndStateSpace);
    const longTaskAfterLanes = await sampleLongTaskTimeline(cdp, 50);

    const compareCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      const waitSolved = async (label = 'compare') => {
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline && store.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (store.physics.status() === 'solving') {
          throw new Error('waitSolved timed out after 25000ms (' + label + ')');
        }
      };
      const presets = store.setupTabs.presets().slice(0, 3).map((p) => p.id);
      const excPresets = store.excitationTabs.presets();
      if (excPresets[0]) {
        store.excitationTabs.applyPreset(excPresets[0].id);
        await waitSolved();
      }
      const t0 = performance.now();
      osc.setComparePresetIds(presets);
      await waitSolved();
      const compareMs = performance.now() - t0;
      const tracks = store.physics.tracks();

      document.getElementById('btnDeltaMode')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const deltaEnabled = osc.deltaMode().enabled;
      document.getElementById('btnDeltaMode')?.click();

      document.getElementById('btnCaliper')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const caliperActive = osc.caliperRange() !== null && Boolean(document.getElementById('caliperReadout'));
      document.getElementById('btnCaliper')?.click();

      const keypoints = osc.keypoints();
      const overlaysBeforeFlag = JSON.stringify(store.overlays.overlays());
      let flagAligned = false;
      let flagPaused = false;
      let flagOverlaysUnchanged = false;
      if (keypoints.length > 0) {
        osc.jumpToFlag(keypoints[0].timeSec);
        await new Promise((r) => setTimeout(r, 40));
        flagAligned = store.playback.isFlagAligned(keypoints[0].timeSec);
        flagPaused = store.playback.mode() === 'paused';
        flagOverlaysUnchanged = JSON.stringify(store.overlays.overlays()) === overlaysBeforeFlag;
      }

      const secondPresetId = presets[1];
      store.playback.setFocusTrack(secondPresetId);
      const focusSwitched = store.playback.focusTrackId() === secondPresetId
        && store.oscilloscopeStack.focusTrackId() === secondPresetId;

      osc.clearPresetCompare();
      await waitSolved();

      return {
        ok: tracks.length === presets.length
          && tracks.every((t) => t.sampleCount > 0 && t.telemetryF64.length === t.sampleCount * 87)
          && deltaEnabled
          && caliperActive
          && keypoints.length > 0
          && flagAligned
          && flagPaused
          && flagOverlaysUnchanged
          && focusSwitched,
        presetCount: tracks.length,
        sampleCounts: tracks.map((t) => t.sampleCount),
        compareMs: Number(compareMs.toFixed(1)),
        deltaEnabled,
        caliperActive,
        keypointCount: keypoints.length,
        flagAligned,
        flagPaused,
        flagOverlaysUnchanged,
        focusSwitched,
      };
    })()`);
    report.presetCompare = compareCheck;
    console.log(
      `[telemetry] osc preset-compare (${compareCheck.presetCount} presets): wall=${compareCheck.compareMs}ms, samples=${JSON.stringify(compareCheck.sampleCounts)}, keypoints=${compareCheck.keypointCount}`,
    );
    recordCheck('osc/binary-preset-compare-delta-caliper-and-pure-time-flags', compareCheck.ok, compareCheck);

    const suspendedCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      const prevBoundary = { ...store.physics.boundary() };
      store.excitationTabs.updateBoundary({ speedKph: 260, targetLatG: 6.8, speedHold: true });
      await new Promise((r) => setTimeout(r, 80));
      const suspended = osc.suspended() === true && store.physics.suspended() === true;
      const overlayVisible = Boolean(document.getElementById('oscSuspendedOverlay'));
      const playbackPaused = store.playback.mode() === 'paused';

      store.excitationTabs.updateBoundary(prevBoundary);
      const dl = Date.now() + 20000;
      while (Date.now() < dl && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('suspendedCheck recovery waitSolved timed out after 20000ms');
      }
      const recovered = !osc.suspended() && !document.getElementById('oscSuspendedOverlay');
      return {
        ok: suspended && overlayVisible && playbackPaused && recovered,
        suspended,
        overlayVisible,
        playbackPaused,
        recovered,
      };
    })()`);
    recordCheck('osc/infeasible-transient-suspended-dimming-and-recovery', suspendedCheck.ok, suspendedCheck);
    const longTaskAfterCompareAndSuspend = await sampleLongTaskTimeline(cdp, 50);

    const replayIo = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      store.playback.pause();
      await new Promise((r) => setTimeout(r, 60));
      const beforeInputJson = JSON.stringify(store.physics.input());
      const expectedSamples = osc.sampleCount();

      const gzipRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'gzip', false);
      const rawRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'none', false);
      const csvRes = await window.__FS01_OSC__.exportReplayFile('csv', 'none', false);

      const gzipBytes = new Uint8Array(gzipRes.data);
      const rawBytes = new Uint8Array(rawRes.data);
      const gzipHeaderOk = gzipBytes[0] === 0x1f && gzipBytes[1] === 0x8b && gzipBytes[2] === 0x08;
      const rawMagic = String.fromCharCode(...rawBytes.slice(0, 8));
      const csvLines = new TextDecoder().decode(csvRes.data).trim().split('\\n');

      const importedGzip = await window.__FS01_OSC__.importReplayFile(gzipRes.data, 'test-gzip.fs01replay');
      const importedSourceKind = store.physics.sourceKind();
      store.physics.exitImportedFile();
      const importedRaw = await window.__FS01_OSC__.importReplayFile(rawRes.data, 'test-raw.fs01replay');
      store.physics.exitImportedFile();

      let corruptRejected = false;
      try {
        await osc.importReplayFile(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4]));
      } catch {
        corruptRejected = true;
      }

      let oversizedRejected = false;
      try {
        const fakeHuge = new File(['x'], 'huge.fs01replay', { type: 'application/octet-stream' });
        Object.defineProperty(fakeHuge, 'size', { value: 65 * 1024 * 1024 });
        await osc.importReplayFile(fakeHuge);
      } catch {
        oversizedRejected = true;
      }

      const dl = Date.now() + 15000;
      while (Date.now() < dl && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('replayIo waitSolved timed out after 15000ms');
      }
      const afterInputJson = JSON.stringify(store.physics.input());
      const liveZeroPollution = afterInputJson === beforeInputJson;

      return {
        ok: gzipHeaderOk
          && rawMagic === 'FS01RPL6'
          && gzipRes.byteLength < rawRes.byteLength
          && csvLines.length === expectedSamples + 1
          && importedSourceKind === 'imported-file'
          && importedGzip.bundle.tracks[0]?.sampleCount === expectedSamples
          && importedRaw.bundle.tracks[0]?.sampleCount === expectedSamples
          && corruptRejected
          && oversizedRejected
          && store.physics.sourceKind() === 'live-experiment'
          && liveZeroPollution,
        expectedSamples,
        rawMagic,
        importedSourceKind,
        gzipBytes: gzipRes.byteLength,
        rawBytes: rawRes.byteLength,
        csvBytes: csvRes.byteLength,
        corruptRejected,
        oversizedRejected,
        liveZeroPollution,
      };
    })()`);
    report.replayRoundTrip = replayIo;
    recordCheck('replay/fs01rpl6-roundtrip-and-negative-rejections', replayIo.ok, replayIo);
    const longTaskAfterReplay = await sampleLongTaskTimeline(cdp, 50);

    const compareFocusReplayRoundTrip = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      const waitSolved = async (label = 'compare-focus-replay') => {
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline && store.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (store.physics.status() === 'solving') {
          throw new Error('waitSolved timed out after 25000ms (' + label + ')');
        }
      };

      const maxExportPackMs = ${Number((25 * ciCpuScale).toFixed(2))};
      const allPresets = store.setupTabs.presets();
      const shortPreset = allPresets.find((p) => p.id === 'builtin-high-df-street') ?? allPresets[2] ?? allPresets[0];
      const longPreset = allPresets.find((p) => p.id === 'builtin-soft-arb-wet')
        ?? allPresets.find((p) => p.id === 'builtin-stiff-front-antidive')
        ?? allPresets[1]
        ?? allPresets[0];
      const dualPresets = [longPreset.id, shortPreset.id];

      const excPresets = store.excitationTabs.presets();
      if (excPresets[0]) {
        store.excitationTabs.applyPreset(excPresets[0].id);
        await waitSolved('excitation');
      }

      store.setupTabs.applyPreset(shortPreset.id);
      await waitSolved('solo-short-preset');
      const soloShortTrack = store.physics.tracks()[0] ?? null;
      const soloShortSampleCount = soloShortTrack?.sampleCount ?? 0;
      const soloShortTerminationKind = soloShortTrack?.terminationKind ?? null;

      osc.setComparePresetIds(dualPresets);
      await waitSolved('dual-compare');
      store.playback.pause();
      await new Promise((r) => setTimeout(r, 40));

      const focusId = shortPreset.id;
      store.playback.setFocusTrack(focusId);
      const focusTrackIdAfterSet = store.playback.focusTrackId();
      const tracks = store.physics.tracks();
      const focusTrack = tracks.find((t) => t.id === focusId) ?? null;
      if (!focusTrack || tracks.length !== 2) {
        return {
          ok: false,
          reason: 'expected-2-compare-tracks',
          trackCount: tracks.length,
          focusId,
          soloShortSampleCount,
        };
      }

      const alignedSampleCount = focusTrack.sampleCount;
      const alignedDurationS = focusTrack.totalDurationS;
      const alignedTelemetry = new Float64Array(focusTrack.telemetryF64);
      const epochBeforeExport = store.physics.episodeEpoch();
      const nonDepartedTracks = tracks.filter((t) => t.terminationKind !== 'departed_cutoff');
      const allNonDepartedAligned = nonDepartedTracks.length === 2
        && nonDepartedTracks.every((t) => t.sampleCount === nonDepartedTracks[0].sampleCount);

      const tExport0 = performance.now();
      const rawRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'none', false);
      const exportPackMs = performance.now() - tExport0;
      const csvRes = await window.__FS01_OSC__.exportReplayFile('csv', 'none', false);
      const epochAfterExport = store.physics.episodeEpoch();

      const rawBytes = new Uint8Array(rawRes.data);
      const rawMagic = String.fromCharCode(...rawBytes.slice(0, 8));
      const csvLines = new TextDecoder().decode(csvRes.data).trim().split('\\n');

      const imported = await window.__FS01_OSC__.importReplayFile(rawRes.data, 'compare-focus-roundtrip.fs01replay');
      const importedTrack = imported.bundle.tracks[0] ?? null;
      const importedSampleCount = importedTrack?.sampleCount ?? 0;
      const importedDurationS = importedTrack?.totalDurationS ?? -1;
      const durationDeltaS = Math.abs(importedDurationS - alignedDurationS);
      let maxTelemetryDiff = Number.POSITIVE_INFINITY;
      if (importedTrack && importedTrack.telemetryF64.length === alignedTelemetry.length) {
        maxTelemetryDiff = 0;
        for (let i = 0; i < alignedTelemetry.length; i += 1) {
          const a = alignedTelemetry[i];
          const b = importedTrack.telemetryF64[i];
          if (Number.isNaN(a) && Number.isNaN(b)) continue;
          const diff = Math.abs(a - b);
          if (diff > maxTelemetryDiff) maxTelemetryDiff = diff;
        }
      }

      store.physics.exitImportedFile();
      await waitSolved('exit-imported');
      osc.clearPresetCompare();
      await waitSolved('clear-compare');
      store.setupTabs.resetAllToBaseline();
      await waitSolved('restore-baseline');

      return {
        ok: tracks.length === 2
          && focusTrackIdAfterSet === shortPreset.id
          && focusTrack.id === shortPreset.id
          && soloShortSampleCount >= 20
          && alignedSampleCount > soloShortSampleCount
          && allNonDepartedAligned
          && rawMagic === 'FS01RPL6'
          && rawRes.sampleCount === alignedSampleCount
          && csvLines.length === alignedSampleCount + 1
          && epochAfterExport === epochBeforeExport
          && exportPackMs <= maxExportPackMs
          && imported.bundle.tracks.length === 1
          && importedSampleCount === alignedSampleCount
          && durationDeltaS <= 1e-9
          && maxTelemetryDiff === 0
          && store.physics.sourceKind() === 'live-experiment',
        dualPresets,
        focusId,
        focusTrackIdAfterSet,
        soloShortSampleCount,
        soloShortTerminationKind,
        allNonDepartedAligned,
        trackSampleCounts: tracks.map((t) => ({ id: t.id, sampleCount: t.sampleCount, terminationKind: t.terminationKind })),
        alignedSampleCount,
        alignedDurationS,
        importedSampleCount,
        importedDurationS,
        durationDeltaS,
        csvRowCount: csvLines.length - 1,
        exportPackMs: Number(exportPackMs.toFixed(2)),
        maxExportPackMs,
        rawByteLength: rawRes.byteLength,
        maxTelemetryDiff,
        epochBeforeExport,
        epochAfterExport,
      };
    })()`);
    report.compareFocusReplayRoundTrip = compareFocusReplayRoundTrip;
    console.log(
      `[telemetry] compare focus replay roundtrip: soloShort=${compareFocusReplayRoundTrip.soloShortSampleCount} -> aligned=${compareFocusReplayRoundTrip.alignedSampleCount} -> imported=${compareFocusReplayRoundTrip.importedSampleCount}, packMs=${compareFocusReplayRoundTrip.exportPackMs}ms <= ${compareFocusReplayRoundTrip.maxExportPackMs}ms, maxDiff=${compareFocusReplayRoundTrip.maxTelemetryDiff}`,
    );
    recordCheck(
      'replay/compare-focus-track-zero-recompute-roundtrip',
      compareFocusReplayRoundTrip.ok,
      compareFocusReplayRoundTrip,
    );
    const longTaskAfterCompareReplay = await sampleLongTaskTimeline(cdp, 50);

    const stressPerf = await cdp.evaluate(`(async () => {
      const osc = window.__FS01_OSC__.controller;
      const multiLane = window.__FS01_OSC__.getMultiLane();
      while (osc.lanes().length < 6) {
        osc.addLane();
      }
      await new Promise((r) => setTimeout(r, 80));

      const loaded = window.__FS01_OSC__.loadSyntheticSeries(6000, true);
      for (let w = 0; w < 20; w += 1) {
        await new Promise((resolve) => requestAnimationFrame(() => {
          multiLane.zoomBy(w % 2 === 0 ? 0.99 : 1.01, 0.5);
          osc.renderFrame();
          resolve();
        }));
      }

      window.__FS01_OSC__.resetPerfStats();
      const stressLongTaskStartIdx = window.__FS01_R42_PROBE__.snapshot().longTasks.length;
      const beforeRenderCount = window.__FS01_OSC__.getPerfStats().multiLane.totalRenderCount;
      const frames = 45;
      const rafDeltas = [];
      let prevRaf = performance.now();
      for (let i = 0; i < frames; i += 1) {
        await new Promise((resolve) => requestAnimationFrame((now) => {
          rafDeltas.push(now - prevRaf);
          prevRaf = now;
          multiLane.zoomBy(i < 20 ? 0.96 : 1.04, 0.5);
          osc.renderFrame();
          resolve();
        }));
      }

      const stats = window.__FS01_OSC__.getPerfStats();
      const sortedRaf = [...rafDeltas].sort((a, b) => a - b);
      const rafP95 = sortedRaf[Math.min(sortedRaf.length - 1, Math.max(0, Math.ceil(sortedRaf.length * 0.95) - 1))] || 0;
      const probe = window.__FS01_R42_PROBE__.snapshot();

      const ml = stats.multiLane;
      const perLaneStats = Object.values(ml.perLane || {});
      const allLanesWebgl2 = perLaneStats.length === 6 && perLaneStats.every((s) => s && s.backend === 'webgl2');
      const renderDelta = ml.totalRenderCount - beforeRenderCount;
      const allLongTasks = Array.isArray(probe.longTasks) ? probe.longTasks : null;
      const longTasks = allLongTasks ? allLongTasks.slice(stressLongTaskStartIdx) : null;
      const frictionRenderCount = stats.friction?.renderCount ?? 0;
      return {
        ok: loaded === 6000
          && ml.laneCount === 6
          && ml.mountedCount === 6
          && allLanesWebgl2
          && renderDelta >= frames * 6
          && frictionRenderCount > 0
          && probe.canvas2dTextureUploads === 0
          && probe.nonExemptCanvas2dContexts === 0
          && probe.oscilloscope2dFallbackContexts === 0
          && probe.longTaskObserverSupported === true
          && longTasks !== null
          && longTasks.length === 0,
        loaded,
        laneCount: ml.laneCount,
        mountedCount: ml.mountedCount,
        allLanesWebgl2,
        renderDelta,
        maxLaneCpuP95Ms: Number(ml.maxLaneCpuP95Ms.toFixed(3)),
        sumLaneCpuLastMs: Number(ml.sumLaneCpuLastMs.toFixed(3)),
        rafP95Ms: Number(rafP95.toFixed(2)),
        frictionRenderCount,
        frictionCpuP95Ms: stats.friction ? Number(stats.friction.cpuMs.p95.toFixed(3)) : null,
        canvas2dTextureUploads: probe.canvas2dTextureUploads,
        nonExemptCanvas2dContexts: probe.nonExemptCanvas2dContexts,
        oscilloscope2dFallbackContexts: probe.oscilloscope2dFallbackContexts,
        longTaskObserverSupported: probe.longTaskObserverSupported,
        stressLongTaskStartIdx,
        totalRecordedLongTasks: allLongTasks ? allLongTasks.length : null,
        longTaskCount: longTasks ? longTasks.length : null,
        longTasks,
      };
    })()`);
    report.stressPerf = stressPerf;
    console.log(
      `[telemetry] osc 6-lane 6000-frame A/B stress: lanes=${stressPerf.laneCount}, maxLaneCpuP95=${stressPerf.maxLaneCpuP95Ms}ms, sumLaneLast=${stressPerf.sumLaneCpuLastMs}ms, raf p95=${stressPerf.rafP95Ms}ms, longTasks=${stressPerf.longTaskCount}`,
    );
    recordCheck('perf/osc-6lane-6000-frames-ab-functional', stressPerf.ok, stressPerf);

    const longTaskFinal = await sampleLongTaskTimeline(cdp, 50);
    const swGpu = Boolean(boot.deferredNoHwGpu);
    const hasStressStartIdx = typeof stressPerf.stressLongTaskStartIdx === 'number';
    const stressStartIdx = hasStressStartIdx
      ? stressPerf.stressLongTaskStartIdx
      : longTaskAfterCompareReplay.count;
    const stressStartIdxValid = hasStressStartIdx && stressStartIdx >= longTaskAfterCompareReplay.count;
    const interactiveSegments = {
      liveStreamAndLanes: summarizeLongTaskSegment(
        longTaskFinal.tasks,
        longTaskAfterBoot.count,
        longTaskAfterLanes.count,
        swGpu
          ? { maxCount: 10, maxSingleMs: 2200, maxTotalMs: 5200 }
          : { maxCount: 3, maxSingleMs: 350, maxTotalMs: 700 },
        ciCpuScale,
      ),
      presetCompareAndSuspendSolve: summarizeLongTaskSegment(
        longTaskFinal.tasks,
        longTaskAfterLanes.count,
        longTaskAfterCompareAndSuspend.count,
        { maxCount: 5, maxSingleMs: 2500, maxTotalMs: 5200 },
        ciCpuScale,
      ),
      replayRoundTrip: summarizeLongTaskSegment(
        longTaskFinal.tasks,
        longTaskAfterCompareAndSuspend.count,
        longTaskAfterReplay.count,
        { maxCount: 3, maxSingleMs: 380, maxTotalMs: 700 },
        ciCpuScale,
      ),
      compareFocusReplayRoundTrip: summarizeLongTaskSegment(
        longTaskFinal.tasks,
        longTaskAfterReplay.count,
        longTaskAfterCompareReplay.count,
        { maxCount: 5, maxSingleMs: 2500, maxTotalMs: 5200 },
        ciCpuScale,
      ),
      stressWarmup: summarizeLongTaskSegment(
        longTaskFinal.tasks,
        longTaskAfterCompareReplay.count,
        stressStartIdx,
        swGpu
          ? { maxCount: 3, maxSingleMs: 260, maxTotalMs: 500 }
          : { maxCount: 2, maxSingleMs: 120, maxTotalMs: 180 },
        ciCpuScale,
      ),
      stressZoom45Frames: summarizeLongTaskSegment(
        longTaskFinal.tasks,
        stressStartIdx,
        longTaskFinal.count,
        { maxCount: 0, maxSingleMs: 0, maxTotalMs: 0 },
      ),
    };
    report.interactiveLongTasks = {
      observerSupported: longTaskFinal.supported,
      observerError: longTaskFinal.error,
      deferredNoHwGpu: swGpu,
      ciCpuScale,
      stressStartIdxValid,
      coldBootLongTaskCount: longTaskAfterBoot.count,
      totalRecordedLongTasks: longTaskFinal.count,
      segments: interactiveSegments,
    };
    console.log(
      `[telemetry] osc interactive long-tasks (swGpu=${swGpu}, ciCpuScale=${ciCpuScale}): boot=${longTaskAfterBoot.count}, liveAndLanes=${interactiveSegments.liveStreamAndLanes.count} (max=${interactiveSegments.liveStreamAndLanes.maxDurationMs}ms), compareSolve=${interactiveSegments.presetCompareAndSuspendSolve.count} (max=${interactiveSegments.presetCompareAndSuspendSolve.maxDurationMs}ms), replay=${interactiveSegments.replayRoundTrip.count} (max=${interactiveSegments.replayRoundTrip.maxDurationMs}ms), warmup=${interactiveSegments.stressWarmup.count}, stress45=${interactiveSegments.stressZoom45Frames.count}`,
    );
    recordCheck(
      'perf/interactive-long-task-budgets',
      longTaskFinal.supported === true
        && stressStartIdxValid
        && Object.values(interactiveSegments).every((seg) => seg.ok),
      report.interactiveLongTasks,
    );

    const finalWorkerProbe = await cdp.evaluate('window.__FS01_WORKER_PROBE__?.snapshot?.() ?? null');
    const allServerErrors = [...cdp.serverErrors, ...server.serverErrors];
    recordCheck(
      'runtime/zero-page-worker-log-network-errors',
      cdp.pageErrors.length === 0
        && cdp.consoleErrors.length === 0
        && cdp.workerErrors.length === 0
        && cdp.logErrors.length === 0
        && cdp.networkErrors.length === 0
        && cdp.httpErrors.length === 0
        && allServerErrors.length === 0
        && finalWorkerProbe?.businessCreated === 0
        && finalWorkerProbe?.unattributedBlobCreated === 0
        && finalWorkerProbe?.poolWithinLimit === true,
      {
        pageErrors: cdp.pageErrors,
        consoleErrors: cdp.consoleErrors,
        workerErrors: cdp.workerErrors,
        logErrors: cdp.logErrors,
        networkErrors: cdp.networkErrors,
        httpErrors: cdp.httpErrors,
        serverErrors: allServerErrors,
        workers: finalWorkerProbe,
      },
    );

    report.checks = checks;
    report.pageErrors = cdp.pageErrors;
    report.consoleErrors = cdp.consoleErrors;
    report.workerErrors = cdp.workerErrors;
    report.logErrors = cdp.logErrors;
    report.networkErrors = cdp.networkErrors;
    report.httpErrors = cdp.httpErrors;
    report.serverErrors = allServerErrors;
    report.ok = checks.every((c) => c.ok);
  } finally {
    watchdog.cancel();
    if (cdp) await cdp.close();
    if (server) await server.close();
  }

  await finalizeGateReport({
    reportPath: REPORT_PATH,
    report,
    label: 'R4-2 v0.11.0 Oscilloscope & FS01RPL6 Replay Verification',
    checks,
  });
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
