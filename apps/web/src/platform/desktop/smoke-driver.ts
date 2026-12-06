import {
  ProtocolException,
  type ReplayCompression,
  type ReplayExportFormat,
  type ReplayExportResult,
  type SweepResultV1,
  type TransportMode,
} from '@fs01/protocol';
import type { OscilloscopeSeries } from '@fs01/oscilloscope';
import {
  finishDesktopSmoke,
  getDesktopHostInfo,
  isDetachedOscilloscopeWindow,
  isTauriDesktop,
} from './tauri-ipc';
import {
  openNativeReplayFile,
  openNativeSetupJson,
  saveNativeBinaryFile,
  saveNativeSweepParquet,
} from './file-dialogs';
import {
  closeDetachedOscWindow,
  getOscBridgeStats,
  openDetachedOscWindow,
  pushOscBaselineABinary,
  pushOscFullSnapshotBinary,
  sendOscControl,
} from './osc-bridge';

export interface SmokeBootMilestones {
  readonly shellReadyMs: number | null;
  readonly appReadyMs: number | null;
  readonly transport: TransportMode | null;
  readonly backend: 'webgpu' | 'webgl2' | null;
  readonly deferredNoHwGpu: boolean;
  readonly gpuAdapterInfo: string | null;
}

export interface SmokeSweepApplySummary {
  readonly crossBackend: boolean;
  readonly withinTolerance: boolean;
  readonly bitExact: boolean;
  readonly maxAbsDiff: number;
}

export interface WorkbenchSmokeHost {
  readonly shellReady: () => boolean;
  readonly appReady: () => boolean;
  readonly bootError: () => string | null;
  readonly activeBackend: () => 'webgpu' | 'webgl2' | 'initializing';
  readonly getBootMilestones: () => SmokeBootMilestones;
  readonly exportSetupJson: (triggerDownload?: boolean) => string;
  readonly importSetupJson: (jsonText: string) => Promise<void>;
  readonly runPresetCompare?: () => Promise<readonly { readonly presetId: string; readonly sampleCount: number }[]>;
  readonly applyGraphicsPreset?: (tier: 'high' | 'balanced') => { readonly preset: string; readonly shadowResolution: number };
  readonly sweep: {
    readonly setGridSize: (id: '16x16') => void;
    readonly setManeuver: (id: 'kerbStrike') => void;
    readonly startSweep: () => Promise<SweepResultV1 | null>;
    readonly applyCell: (ix: number, iy: number) => Promise<SmokeSweepApplySummary | null>;
    readonly isNativeBackend: () => boolean;
  };
  readonly oscilloscope: {
    readonly loadSyntheticSeriesForBenchmark: (count?: number, pinBaseline?: boolean) => number;
    readonly exportReplayFile: (
      format?: ReplayExportFormat,
      compression?: ReplayCompression,
      triggerDownload?: boolean,
    ) => Promise<ReplayExportResult>;
    readonly importReplayFile: (
      input: File | ArrayBuffer | Uint8Array,
    ) => Promise<{ readonly series: { readonly sampleCount: number } }>;
    readonly returnToLive: () => Promise<void>;
    readonly getLiveSeries: () => OscilloscopeSeries;
    readonly baselineA: () => { readonly label: string; readonly series: OscilloscopeSeries } | null;
  };
}

function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const start = performance.now();
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (performance.now() - start > timeoutMs) {
        reject(new Error(`Timeout waiting for ${label} (${timeoutMs} ms)`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

function joinPath(dir: string, file: string): string {
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${file}` : `${dir}/${file}`;
}

const SOFTWARE_GPU_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;

function probeDesktopGpuRenderer(
  milestones: SmokeBootMilestones,
): {
  renderer: string | null;
  vendor: string | null;
  softwareGpu: boolean;
  source: string;
} {
  let renderer: string | null = milestones.gpuAdapterInfo ?? null;
  let vendor: string | null = null;
  let source = milestones.gpuAdapterInfo ? 'boot-milestones' : 'none';

  try {
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as WebGLRenderingContext | null;
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const unmaskedRenderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '').trim() : '';
      const unmaskedVendor = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? '').trim() : '';
      const stdRenderer = String(gl.getParameter(gl.RENDERER) ?? '').trim();
      const stdVendor = String(gl.getParameter(gl.VENDOR) ?? '').trim();
      const probedRenderer = unmaskedRenderer || stdRenderer || null;
      const probedVendor = unmaskedVendor || stdVendor || null;
      if (probedRenderer && (!renderer || SOFTWARE_GPU_RENDERER_RE.test(probedRenderer))) {
        renderer = probedRenderer;
        source = unmaskedRenderer ? 'webgl-unmasked' : 'webgl-standard';
      }
      vendor = probedVendor;
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    // Fall back to boot milestones GPU info when WebGL probing is unavailable.
  }

  const softwareGpu = Boolean(
    milestones.deferredNoHwGpu
    || (renderer !== null && SOFTWARE_GPU_RENDERER_RE.test(renderer))
    || (vendor !== null && SOFTWARE_GPU_RENDERER_RE.test(vendor)),
  );

  return { renderer, vendor, softwareGpu, source };
}

/**
 * Automated real-host smoke driver activated ONLY when the Tauri host is launched
 * with `FS01_SMOKE_MODE=tti` or `FS01_SMOKE_MODE=e2e` by `tools/verify-r5-desktop.mjs`.
 * Zero side effects in normal desktop sessions.
 */
export function startDesktopSmokeDriverIfConfigured(store: WorkbenchSmokeHost): void {
  if (!isTauriDesktop() || isDetachedOscilloscopeWindow()) return;

  const consoleErrors: string[] = [];
  const consoleWarns: string[] = [];
  const pageErrors: string[] = [];

  void (async () => {
    const hostInfo = await getDesktopHostInfo();
    if (!hostInfo || !hostInfo.smokeMode) return;

    const origError = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((a) => String(a)).join(' '));
      origError(...args);
    };
    const origWarn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
      consoleWarns.push(args.map((a) => String(a)).join(' '));
      origWarn(...args);
    };
    window.addEventListener('error', (ev) => {
      pageErrors.push(ev.message || String(ev.error));
    });
    window.addEventListener('unhandledrejection', (ev) => {
      pageErrors.push(String(ev.reason));
    });

    try {
      await waitUntil(() => store.shellReady(), 25_000, 'fs01-shell-ready');
      await waitUntil(() => store.appReady(), 45_000, 'fs01-app-ready');

      const milestones = store.getBootMilestones();
      const gpuProbe = probeDesktopGpuRenderer(milestones);
      const swRegistrations = typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? await navigator.serviceWorker.getRegistrations().then((r) => r.length).catch(() => 0)
        : 0;

      if (hostInfo.smokeMode === 'tti') {
        const report = {
          mode: 'tti',
          ok:
            store.bootError() === null
            && pageErrors.length === 0
            && consoleErrors.length === 0
            && swRegistrations === 0,
          hostInfo,
          milestones,
          gpuProbe,
          serviceWorkerRegistrations: swRegistrations,
          bootError: store.bootError(),
          consoleErrors,
          pageErrors,
        };
        await finishDesktopSmoke(report, report.ok ? 0 : 1);
        return;
      }

      if (hostInfo.smokeMode === 'e2e') {
        const tempDir = hostInfo.smokeTempDir;
        if (!tempDir || !hostInfo.allowDirectIo) {
          throw new Error('FS01_SMOKE_TEMP_DIR and FS01_TEST_ALLOW_DIRECT_IO=1 are required for e2e mode');
        }

        // 1. Offline & SW-free desktop verification
        const offlineChecks = {
          protocol: window.location.protocol,
          serviceWorkerRegistrations: swRegistrations,
          transport: milestones.transport,
          backend: milestones.backend,
          deferredNoHwGpu: milestones.deferredNoHwGpu,
        };

        // 2. Native Rayon sweep over binary ipc::Channel + crossBackend: true registration + atomic sweepApply (<1e-6)
        store.sweep.setGridSize('16x16');
        store.sweep.setManeuver('kerbStrike');
        const sweepStartMs = performance.now();
        const sweepRes = await store.sweep.startSweep();
        const sweepElapsedMs = performance.now() - sweepStartMs;
        if (!sweepRes || sweepRes.status !== 'completed' || sweepRes.completedCount !== 256) {
          throw new Error(`Native sweep failed: status=${sweepRes?.status}, completed=${sweepRes?.completedCount}`);
        }
        const applySummary = await store.sweep.applyCell(3, 4);
        if (!applySummary || !applySummary.crossBackend || !applySummary.withinTolerance) {
          throw new Error(`Native sweepApply failed: ${JSON.stringify(applySummary)}`);
        }

        // 3. Export completed sweep to native Parquet (reusing fs01-physics write_parquet)
        const parquetPath = joinPath(tempDir, 'smoke-sweep.parquet');
        const parquetSave = await saveNativeSweepParquet(sweepRes.runId, 'smoke-sweep.parquet', parquetPath);
        if (!parquetSave.saved || parquetSave.byteLength <= 100) {
          throw new Error(`Parquet export failed: ${JSON.stringify(parquetSave)}`);
        }

        // 4. Export 100 Hz replay (.fs01replay gz + .csv) & setup (.json) via InvokeBody::Raw
        store.oscilloscope.loadSyntheticSeriesForBenchmark(6_000, true);
        const replayExport = await store.oscilloscope.exportReplayFile('fs01replay', 'gzip', false);
        const replayPath = joinPath(tempDir, 'smoke-replay.fs01replay');
        const replaySave = await saveNativeBinaryFile('fs01replay', replayExport.data, 'smoke-replay.fs01replay', replayPath);

        const csvExport = await store.oscilloscope.exportReplayFile('csv', 'none', false);
        const csvPath = joinPath(tempDir, 'smoke-telemetry.csv');
        const csvSave = await saveNativeBinaryFile('csv', csvExport.data, 'smoke-telemetry.csv', csvPath);

        const setupText = store.exportSetupJson(false);
        const setupPath = joinPath(tempDir, 'smoke-setup.json');
        const setupSave = await saveNativeBinaryFile('json', setupText, 'smoke-setup.json', setupPath);

        // 5. Open symmetry checks (§8.6.2): allow .fs01replay & .json, FORBID .parquet & .csv
        const openedReplay = await openNativeReplayFile(replayPath);
        if (openedReplay.cancelled || !openedReplay.data || openedReplay.data.byteLength !== replayExport.byteLength) {
          throw new Error('Native open .fs01replay roundtrip mismatch');
        }
        const importedReplay = await store.oscilloscope.importReplayFile(openedReplay.data);
        await store.oscilloscope.returnToLive();

        const openedSetup = await openNativeSetupJson(setupPath);
        if (openedSetup.cancelled || !openedSetup.text) {
          throw new Error('Native open .json roundtrip failed');
        }
        await store.importSetupJson(openedSetup.text);

        let parquetOpenRejectedCode: string | null = null;
        try {
          await openNativeReplayFile(parquetPath);
        } catch (err) {
          parquetOpenRejectedCode = err instanceof ProtocolException ? err.code : String(err);
        }

        let csvOpenRejectedCode: string | null = null;
        try {
          await openNativeReplayFile(csvPath);
        } catch (err) {
          csvOpenRejectedCode = err instanceof ProtocolException ? err.code : String(err);
        }

        // 6. v0.9.0 multi-preset binary comparison & graphics settings check
        let presetCompareCheck: { ok: boolean; trackCount: number; minSamples: number } = {
          ok: true,
          trackCount: 0,
          minSamples: 0,
        };
        if (store.runPresetCompare) {
          const tracks = await store.runPresetCompare();
          const minSamples = tracks.length > 0 ? Math.min(...tracks.map((t) => t.sampleCount)) : 0;
          presetCompareCheck = {
            ok: tracks.length >= 2 && minSamples > 0,
            trackCount: tracks.length,
            minSamples,
          };
        }

        let graphicsCheck: { ok: boolean; highPreset: string | null; restoredPreset: string | null } = {
          ok: true,
          highPreset: null,
          restoredPreset: null,
        };
        if (store.applyGraphicsPreset) {
          const hi = store.applyGraphicsPreset('high');
          const bal = store.applyGraphicsPreset('balanced');
          graphicsCheck = {
            ok: hi.preset === 'high' && hi.shadowResolution >= 4096 && bal.preset === 'balanced',
            highPreset: hi.preset,
            restoredPreset: bal.preset,
          };
        }

        // 7. Detached secondary oscilloscope window open/binary sync/Pin A/close/zero-leak (§8.6.3)
        store.oscilloscope.loadSyntheticSeriesForBenchmark(6_000, true);
        await pushOscFullSnapshotBinary(store.oscilloscope.getLiveSeries(), 'live');
        const pinA = store.oscilloscope.baselineA();
        if (pinA) {
          await pushOscBaselineABinary(pinA.label, pinA.series);
        }

        await openDetachedOscWindow();
        await waitUntil(() => false, 150, 'settle').catch(() => undefined);

        // Wait until the detached oscilloscope window subscribes via binary ipc::Channel
        let activeStats = await getOscBridgeStats();
        const subDeadline = performance.now() + 12_000;
        while (activeStats.subscriberCount < 1 && performance.now() < subDeadline) {
          await new Promise((r) => setTimeout(r, 80));
          activeStats = await getOscBridgeStats();
        }
        if (activeStats.subscriberCount < 1) {
          throw new Error(`Detached oscilloscope window did not subscribe via binary channel: ${JSON.stringify(activeStats)}`);
        }

        // Push multi-lane control sync + scalar channel switch + full 84-f64 binary snapshot while detached
        await sendOscControl({
          sourceWindow: 'main',
          action: 'lanes',
          lanes: [
            { id: 'lane-1', groupId: 'loads' },
            { id: 'lane-2', groupId: 'ride' },
          ],
          deltaMode: true,
          bottomPanelMode: 'gg',
        });
        await sendOscControl({
          sourceWindow: 'main',
          action: 'channel-group',
          channelGroup: 'ride',
        });
        await pushOscFullSnapshotBinary(store.oscilloscope.getLiveSeries(), 'live');
        const statsWhileOpen = await getOscBridgeStats();

        // Close detached window and verify subscriber count returns strictly to 0 (zero leak)
        await closeDetachedOscWindow();
        let statsAfterClose = await getOscBridgeStats();
        const closeDeadline = performance.now() + 8_000;
        while ((statsAfterClose.subscriberCount !== 0 || statsAfterClose.detached) && performance.now() < closeDeadline) {
          await new Promise((r) => setTimeout(r, 60));
          statsAfterClose = await getOscBridgeStats();
        }

        const report = {
          mode: 'e2e',
          ok:
            store.bootError() === null
            && pageErrors.length === 0
            && consoleErrors.length === 0
            && swRegistrations === 0
            && applySummary.crossBackend
            && applySummary.withinTolerance
            && parquetSave.saved
            && replaySave.saved
            && csvSave.saved
            && setupSave.saved
            && parquetOpenRejectedCode === 'E_UNSUPPORTED'
            && csvOpenRejectedCode === 'E_UNSUPPORTED'
            && presetCompareCheck.ok
            && graphicsCheck.ok
            && statsWhileOpen.subscriberCount >= 1
            && statsWhileOpen.binaryFramesSent >= 2
            && statsWhileOpen.binaryBytesSent >= 3_456_000
            && statsAfterClose.subscriberCount === 0
            && !statsAfterClose.detached,
          hostInfo,
          milestones,
          gpuProbe,
          serviceWorkerRegistrations: swRegistrations,
          offlineChecks,
          presetCompareCheck,
          graphicsCheck,
          nativeSweep: {
            backend: store.sweep.isNativeBackend() ? 'tauri-hybrid-rayon' : 'web-pool',
            runId: sweepRes.runId,
            completedCount: sweepRes.completedCount,
            elapsedMs: sweepElapsedMs,
            applySummary: {
              crossBackend: applySummary.crossBackend,
              withinTolerance: applySummary.withinTolerance,
              bitExact: applySummary.bitExact,
              maxAbsDiff: applySummary.maxAbsDiff,
            },
          },
          fileIo: {
            parquetSave,
            replaySave,
            csvSave,
            setupSave,
            importedReplaySampleCount: importedReplay.series.sampleCount,
            parquetOpenRejectedCode,
            csvOpenRejectedCode,
          },
          oscBridge: {
            statsWhileOpen,
            statsAfterClose,
          },
          bootError: store.bootError(),
          consoleErrors,
          pageErrors,
        };

        await finishDesktopSmoke(report, report.ok ? 0 : 1);
      }
    } catch (err) {
      const report = {
        mode: hostInfo.smokeMode,
        ok: false,
        error: err instanceof Error ? `${err.name}: ${err.message}\n${err.stack || ''}` : String(err),
        bootError: store.bootError(),
        activeBackend: store.activeBackend(),
        milestones: store.getBootMilestones(),
        consoleErrors,
        consoleWarns,
        pageErrors,
      };
      await finishDesktopSmoke(report, 1).catch(() => undefined);
    }
  })();
}
