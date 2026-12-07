#!/usr/bin/env node
/**
 * v0.9.0 Multi-Lane Oscilloscope, 84-f64 Telemetry, Binary Preset Comparison,
 * G-G Envelope & Replay Round-Trip Verification Gate (`verify-r4-oscilloscope`).
 */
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
} from './lib/chrome.mjs';
import {
  assert,
  collectHostMetadata,
  createGateRecorder,
  detectEnvironmentThrottling,
  finalizeGateReport,
} from './lib/gate-report.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-oscilloscope-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);

  const chromePath = browserGate('verify-r4-oscilloscope');
  const watchdog = createWatchdog({ label: 'verify-r4-oscilloscope' });
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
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
      initScript: buildCanvas2dUploadProbeScript({
        globalName: '__FS01_R42_PROBE__',
        trackLongTasks: true,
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
      boot: null,
      presetCompare: null,
      stressPerf: null,
      replayRoundTrip: null,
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
      backend: window.__FS01_WORKSTATION__.store.graphicsSettings.activeBackend(),
      probe: window.__FS01_R42_PROBE__.snapshot(),
    })`);
    recordCheck(
      'runtime/crossOriginIsolated-and-zero-3d-canvas2d',
      initEnv.crossOriginIsolated
        && initEnv.transport === 'shared'
        && initEnv.probe.canvas2dTextureUploads === 0
        && initEnv.probe.nonExemptCanvas2dContexts === 0
        && initEnv.probe.offscreen2dContexts === 0
        && initEnv.probe.canvas2dImageBitmaps === 0,
      initEnv,
    );

    // 1. v0.10.0 Dynamic Episode 100 Hz 84-f64 multi-lane WebGL2 rendering + zero drops.
    const liveStream = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      const excPresets = store.excitationTabs.presets();
      if (excPresets[0]) {
        await store.excitationTabs.applyPreset(excPresets[0].id, { autoInject: false });
      }
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && store.physicsEpisode.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      osc.renderFrame();
      const series = window.__FS01_OSC__.getLiveSeries();
      const laneCanvases = document.querySelectorAll('#oscLanesWrap [data-lane-canvas]').length;
      const perf = window.__FS01_OSC__.getPerfStats();
      return {
        ok: laneCanvases >= 2
          && store.physicsEpisode.mode() === 'dynamic'
          && series.sampleStride === 84
          && osc.sampleCount() >= 20
          && osc.totalDropped() === 0
          && perf.multiLane.laneCount === laneCanvases
          && perf.friction?.backend === 'webgl2',
        laneCanvases,
        episodeMode: store.physicsEpisode.mode(),
        sampleStride: series.sampleStride,
        sampleCount: osc.sampleCount(),
        totalDropped: osc.totalDropped(),
        laneCount: perf.multiLane.laneCount,
        frictionBackend: perf.friction?.backend ?? null,
      };
    })()`);
    recordCheck('osc/live-100hz-84f64-multilane-webgl2', liveStream.ok, liveStream);

    // 2. Add/remove lanes up to 6 lanes + switch channel groups + 2x2 Friction Circles <-> G-G Envelope toggle.
    const lanesAndStateSpace = await cdp.evaluate(`(async () => {
      const osc = window.__FS01_OSC__.controller;
      const initialCount = osc.lanes().length;
      while (osc.lanes().length < 6) {
        document.getElementById('btnAddOscLane')?.click();
        await new Promise((r) => setTimeout(r, 30));
      }
      const maxCount = osc.lanes().length;
      const addDisabledAt6 = Boolean(document.getElementById('btnAddOscLane')?.disabled);

      // Verify G-G diagram switch & back to 2x2 friction circles
      document.getElementById('btnViewGG')?.click();
      await new Promise((r) => setTimeout(r, 80));
      osc.renderFrame();
      const ggCanvas = Boolean(document.getElementById('oscGgCanvas'));
      const ggPerf = window.__FS01_OSC__.getPerfStats().gg;

      document.getElementById('btnViewFriction')?.click();
      await new Promise((r) => setTimeout(r, 80));
      osc.renderFrame();
      const fricCanvas = Boolean(document.getElementById('oscFrictionCanvas'));
      const fricState = osc.frictionState();

      // Trim back to 3 lanes for interactive checks
      while (osc.lanes().length > 3) {
        const last = osc.lanes()[osc.lanes().length - 1];
        osc.removeLane(last.id);
      }

      return {
        ok: initialCount >= 2
          && maxCount === 6
          && addDisabledAt6
          && ggCanvas
          && ggPerf?.backend === 'webgl2'
          && fricCanvas
          && Boolean(fricState && fricState.corners.length === 4),
        initialCount,
        maxCount,
        addDisabledAt6,
        ggBackend: ggPerf?.backend ?? null,
        fricCorners: fricState?.corners?.length ?? 0,
      };
    })()`);
    recordCheck('osc/6-lane-stack-and-friction-gg-statespace', lanesAndStateSpace.ok, lanesAndStateSpace);

    // 3. Cross-preset binary comparison (2+ tuning presets) + Δ B-A mode + dual-cursor caliper + keypoint flag jump.
    const compareCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      const presets = store.setupTabs.presets().slice(0, 3).map((p) => p.id);
      // Apply an exciting built-in program so waveforms and keypoints are rich.
      const excPresets = store.excitationTabs.presets();
      if (excPresets[0]) {
        await store.excitationTabs.applyPreset(excPresets[0].id, { autoInject: false });
      }
      const t0 = performance.now();
      const tracks = await osc.runPresetCompare(presets);
      const compareMs = performance.now() - t0;

      // Toggle Δ B-A and dual-cursor caliper via UI buttons
      document.getElementById('btnDeltaMode')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const deltaEnabled = osc.deltaMode().enabled;
      document.getElementById('btnDeltaMode')?.click();

      document.getElementById('btnCaliper')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const caliperActive = osc.caliperRange() !== null && Boolean(document.getElementById('caliperReadout'));
      document.getElementById('btnCaliper')?.click();

      const keypoints = osc.keypoints();
      let jumpedToFlag = false;
      if (keypoints.length > 0) {
        await osc.jumpToFlag(keypoints[0]);
        jumpedToFlag = store.rigViewport.frozenAtFlag() !== null;
      }

      // Switch 3D focused preset via TimelineTransportBar / transport.setFocusTrack
      const secondPresetId = presets[1];
      store.transport.setFocusTrack(secondPresetId);
      const focusSwitched = store.transport.focusTrackId() === secondPresetId
        && store.oscilloscopeStack.focusTrackId() === secondPresetId;

      osc.clearPresetCompare();
      const exitDeadline = Date.now() + 15000;
      while (Date.now() < exitDeadline && store.physicsEpisode.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      await osc.returnToLive();

      return {
        ok: tracks.length === presets.length
          && tracks.every((t) => t.sampleCount > 0 && t.series.sampleStride === 84)
          && deltaEnabled
          && caliperActive
          && keypoints.length > 0 && jumpedToFlag
          && focusSwitched,
        presetCount: tracks.length,
        sampleCounts: tracks.map((t) => t.sampleCount),
        compareMs: Number(compareMs.toFixed(1)),
        deltaEnabled,
        caliperActive,
        keypointCount: keypoints.length,
        jumpedToFlag,
        focusSwitched,
      };
    })()`);
    report.presetCompare = compareCheck;
    console.log(
      `[telemetry] osc preset-compare (${compareCheck.presetCount} presets, non-blocking in v0.9.0): wall=${compareCheck.compareMs}ms, samples=${JSON.stringify(compareCheck.sampleCounts)}, keypoints=${compareCheck.keypointCount}`,
    );
    recordCheck('osc/binary-preset-compare-delta-caliper-and-flags', compareCheck.ok, compareCheck);

    // 4. .fs01replay (gzip & raw) & 84-column .csv export/import round-trip + negative rejections.
    const replayIo = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const osc = window.__FS01_OSC__.controller;
      await store.pause();
      await new Promise((r) => setTimeout(r, 80));
      osc.drainFromBackend();
      const beforeLive = await window.__FS01_OSC__.captureSnapshot();
      const expectedSamples = osc.sampleCount();

      const gzipRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'gzip', false);
      const rawRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'none', false);
      const csvRes = await window.__FS01_OSC__.exportReplayFile('csv', 'none', false);

      const gzipBytes = new Uint8Array(gzipRes.data);
      const rawBytes = new Uint8Array(rawRes.data);
      const gzipHeaderOk = gzipBytes[0] === 0x1f && gzipBytes[1] === 0x8b && gzipBytes[2] === 0x08;
      const rawMagic = String.fromCharCode(...rawBytes.slice(0, 8));
      const csvLines = new TextDecoder().decode(csvRes.data).trim().split('\\n');

      const importedGzip = await window.__FS01_OSC__.importReplayFile(gzipRes.data);
      const importedSourceKind = store.physicsEpisode.sourceKind();
      await store.physicsEpisode.exitImportedFile();
      const importedRaw = await window.__FS01_OSC__.importReplayFile(rawRes.data);
      await store.physicsEpisode.exitImportedFile();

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

      const afterLive = await window.__FS01_OSC__.captureSnapshot();
      const liveZeroPollution = JSON.stringify(afterLive?.replay) === JSON.stringify(beforeLive?.replay);

      return {
        ok: gzipHeaderOk
          && rawMagic === 'FS01RPL5'
          && gzipRes.byteLength < rawRes.byteLength
          && csvLines.length === expectedSamples + 1
          && importedSourceKind === 'imported-file'
          && importedGzip.series.sampleCount === expectedSamples
          && importedRaw.series.sampleCount === expectedSamples
          && corruptRejected
          && oversizedRejected
          && osc.sourceMode() === 'live'
          && store.physicsEpisode.sourceKind() === 'live-experiment'
          && store.replaySession() === null
          && liveZeroPollution,
        expectedSamples,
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
    recordCheck('replay/fs01replay-roundtrip-and-negative-rejections', replayIo.ok, replayIo);

    // 5. 6-lane 6,000-frame A/B continuous zoom/pan stress telemetry (functional hard-blocking, timing report-only).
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
      return {
        ok: loaded === 6000
          && ml.laneCount === 6
          && ml.mountedCount === 6
          && ml.totalRenderCount >= frames * 6
          && probe.canvas2dTextureUploads === 0
          && probe.nonExemptCanvas2dContexts === 0,
        loaded,
        laneCount: ml.laneCount,
        mountedCount: ml.mountedCount,
        totalRenderCount: ml.totalRenderCount,
        maxLaneCpuP95Ms: Number(ml.maxLaneCpuP95Ms.toFixed(3)),
        sumLaneCpuLastMs: Number(ml.sumLaneCpuLastMs.toFixed(3)),
        rafP95Ms: Number(rafP95.toFixed(2)),
        frictionCpuP95Ms: stats.friction ? Number(stats.friction.cpuMs.p95.toFixed(3)) : null,
        canvas2dTextureUploads: probe.canvas2dTextureUploads,
        nonExemptCanvas2dContexts: probe.nonExemptCanvas2dContexts,
        oscilloscope2dFallbackContexts: probe.oscilloscope2dFallbackContexts,
      };
    })()`);
    report.stressPerf = stressPerf;
    console.log(
      `[telemetry] osc 6-lane 6000-frame A/B stress (non-blocking timing in v0.9.0): lanes=${stressPerf.laneCount}, maxLaneCpuP95=${stressPerf.maxLaneCpuP95Ms}ms, sumLaneLast=${stressPerf.sumLaneCpuLastMs}ms, raf p95=${stressPerf.rafP95Ms}ms`,
    );
    recordCheck('perf/osc-6lane-6000-frames-ab-functional', stressPerf.ok, stressPerf);

    // 6. Zero errors across page/console/worker/log/network/http/server.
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
    label: 'R4-2 v0.9.0 Oscilloscope Verification',
    checks,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
