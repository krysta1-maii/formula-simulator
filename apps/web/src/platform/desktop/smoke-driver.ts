import { createEffect, createRoot } from 'solid-js';
import {
  ProtocolException,
  type ReplayCompression,
  type ReplayExportFormat,
  type ReplayExportResult,
  type SweepResult,
  type TransportMode,
} from '@fs01/protocol';
import {
  finishDesktopSmoke,
  getDesktopHostInfo,
  isTauriDesktop,
  reportDesktopMilestone,
} from './tauri-ipc';
import {
  openNativeReplayFile,
  openNativeSetupJson,
  saveNativeBinaryFile,
  saveNativeSweepParquet,
} from './file-dialogs';

declare global {
  interface ImportMetaEnv {
    readonly VITE_FS01_DESKTOP_SMOKE?: string;
  }
}

export interface SmokeBootMilestones {
  readonly shellReadyMs: number | null;
  readonly appReadyMs: number | null;
  readonly transport: TransportMode | null;
  readonly backend: 'webgpu' | 'webgl2' | null;
  readonly deferredNoHwGpu: boolean;
  readonly gpuAdapterInfo: string | null;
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
    readonly startSweep: () => Promise<SweepResult | null>;
    readonly applyCell: (ix: number, iy: number) => Promise<boolean>;
    readonly isNativeBackend: () => boolean;
  };
  readonly replay: {
    readonly exportReplayFile: (
      format?: ReplayExportFormat,
      compression?: ReplayCompression,
      triggerDownload?: boolean,
    ) => Promise<ReplayExportResult>;
    readonly importReplayFile: (
      input: File | ArrayBuffer | Uint8Array,
      fileName?: string | null,
    ) => Promise<{ readonly sampleCount: number }>;
    readonly exitImportedReplay: () => Promise<void>;
  };
}

function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  getBootError?: () => string | null,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    try {
      if (predicate()) {
        resolve();
        return;
      }
      const initialBootError = getBootError ? getBootError() : null;
      if (initialBootError !== null) {
        reject(new Error(`Boot failed while waiting for ${label}: ${initialBootError}`));
        return;
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    let disposeRoot: (() => void) | null = null;
    let signal: AbortSignal | null = null;

    const cleanup = (): void => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
        signal = null;
      }
      if (disposeRoot) {
        const dispose = disposeRoot;
        disposeRoot = null;
        dispose();
      }
    };

    const finishResolve = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = (): void => {
      finishReject(new Error(`Timeout waiting for ${label} (${timeoutMs} ms)`));
    };

    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signal = AbortSignal.timeout(Math.max(0, timeoutMs));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    createRoot((dispose) => {
      disposeRoot = dispose;
      createEffect(() => {
        if (settled) return;
        try {
          const ready = predicate();
          const bootErr = getBootError ? getBootError() : null;
          if (ready) {
            finishResolve();
            return;
          }
          if (bootErr !== null) {
            finishReject(new Error(`Boot failed while waiting for ${label}: ${bootErr}`));
          }
        } catch (err) {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    if (settled && disposeRoot) {
      cleanup();
    }
  });
}

function withStepTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
    return promise;
  }
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timeout waiting for ${label} (${timeoutMs} ms)`));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function summarizeSmokeError(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return 'unknown';
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
}

async function reportSmokeStep(step: `smoke-${string}`): Promise<void> {
  if (import.meta.env.VITE_FS01_DESKTOP_SMOKE !== '1') return;
  if (!isTauriDesktop()) return;
  const webElapsedMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  await reportDesktopMilestone({ milestone: step, webElapsedMs }, { timeoutMs: 2_000 }).catch(() => null);
}

function joinPath(dir: string, file: string): string {
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${file}` : `${dir}/${file}`;
}

const SOFTWARE_GPU_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;
const PLACEHOLDER_GPU_ADAPTER_NAMES: ReadonlySet<string> = new Set([
  'Initializing GPU Adapter',
  'WebGPU Adapter',
  'WebGL2 Renderer',
]);

function hasConcreteGpuAdapterInfo(info: string | null): info is string {
  if (typeof info !== 'string') return false;
  const trimmed = info.trim();
  return trimmed.length > 0 && !PLACEHOLDER_GPU_ADAPTER_NAMES.has(trimmed);
}

function probeDesktopGpuRenderer(
  milestones: SmokeBootMilestones,
): {
  renderer: string | null;
  vendor: string | null;
  softwareGpu: boolean;
  source: string;
} {
  const milestoneAdapter = typeof milestones.gpuAdapterInfo === 'string'
    ? milestones.gpuAdapterInfo.trim()
    : '';
  let renderer: string | null = milestoneAdapter.length > 0 ? milestoneAdapter : null;
  let vendor: string | null = null;
  let source = renderer ? 'boot-milestones' : 'none';

  if (hasConcreteGpuAdapterInfo(renderer)) {
    const softwareGpu = Boolean(
      milestones.deferredNoHwGpu || SOFTWARE_GPU_RENDERER_RE.test(renderer),
    );
    return { renderer, vendor, softwareGpu, source };
  }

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
  }

  const softwareGpu = Boolean(
    milestones.deferredNoHwGpu
    || (renderer !== null && SOFTWARE_GPU_RENDERER_RE.test(renderer))
    || (vendor !== null && SOFTWARE_GPU_RENDERER_RE.test(vendor)),
  );

  return { renderer, vendor, softwareGpu, source };
}

export function startDesktopSmokeDriverIfConfigured(store: WorkbenchSmokeHost): void {
  if (import.meta.env.VITE_FS01_DESKTOP_SMOKE !== '1') return;
  if (!isTauriDesktop()) return;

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
      await waitUntil(() => store.shellReady(), 25_000, 'fs01-shell-ready', () => store.bootError());
      await waitUntil(() => store.appReady(), 45_000, 'fs01-app-ready', () => store.bootError());
      await reportSmokeStep('smoke-after-app-ready');

      const milestones = store.getBootMilestones();
      const gpuProbe = probeDesktopGpuRenderer(milestones);
      await reportSmokeStep('smoke-after-gpu-probe');

      let swRegistrations = 0;
      let swCheckTimedOut = false;
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        try {
          const regs = await withStepTimeout(
            navigator.serviceWorker.getRegistrations(),
            3_000,
            'serviceWorker.getRegistrations',
          );
          swRegistrations = regs.length;
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Timeout waiting for serviceWorker.getRegistrations')) {
            swCheckTimedOut = true;
          }
          swRegistrations = 0;
        }
      }
      await reportSmokeStep('smoke-after-sw-check');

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
          swCheckTimedOut,
          bootError: store.bootError(),
          consoleErrors,
          pageErrors,
        };
        await reportSmokeStep('smoke-finish');
        await finishDesktopSmoke(report, report.ok ? 0 : 1);
        return;
      }

      if (hostInfo.smokeMode === 'e2e') {
        const tempDir = hostInfo.smokeTempDir;
        if (!tempDir || !hostInfo.allowDirectIo) {
          throw new Error('FS01_SMOKE_TEMP_DIR and FS01_TEST_ALLOW_DIRECT_IO=1 are required for e2e mode');
        }

        const offlineChecks = {
          protocol: window.location.protocol,
          serviceWorkerRegistrations: swRegistrations,
          swCheckTimedOut,
          transport: milestones.transport,
          backend: milestones.backend,
          deferredNoHwGpu: milestones.deferredNoHwGpu,
        };

        store.sweep.setGridSize('16x16');
        await reportSmokeStep('smoke-sweep-start');
        const sweepStartMs = performance.now();
        const sweepRes = await withStepTimeout(
          store.sweep.startSweep(),
          45_000,
          'store.sweep.startSweep',
        );
        const sweepElapsedMs = performance.now() - sweepStartMs;
        if (!sweepRes || sweepRes.status !== 'completed' || sweepRes.completedCount !== 256) {
          throw new Error(`Native sweep failed: status=${sweepRes?.status}, completed=${sweepRes?.completedCount}`);
        }
        await reportSmokeStep('smoke-sweep-done');

        const applied = await withStepTimeout(
          store.sweep.applyCell(3, 4),
          20_000,
          'store.sweep.applyCell',
        );
        if (!applied) {
          throw new Error('Native sweep applyCell returned false');
        }
        await reportSmokeStep('smoke-apply-cell-done');

        const parquetPath = joinPath(tempDir, 'smoke-sweep.parquet');
        const parquetSave = await withStepTimeout(
          saveNativeSweepParquet(sweepRes.runId, 'smoke-sweep.parquet', parquetPath),
          20_000,
          'saveNativeSweepParquet',
        );
        if (!parquetSave.saved || parquetSave.byteLength <= 100) {
          throw new Error(`Parquet export failed: ${JSON.stringify(parquetSave)}`);
        }
        await reportSmokeStep('smoke-parquet-done');

        const replayExport = await store.replay.exportReplayFile('fs01replay', 'gzip', false);
        const replayPath = joinPath(tempDir, 'smoke-replay.fs01replay');
        const replaySave = await saveNativeBinaryFile('fs01replay', replayExport.data, 'smoke-replay.fs01replay', replayPath);

        const csvExport = await store.replay.exportReplayFile('csv', 'none', false);
        const csvPath = joinPath(tempDir, 'smoke-telemetry.csv');
        const csvSave = await saveNativeBinaryFile('csv', csvExport.data, 'smoke-telemetry.csv', csvPath);

        const setupText = store.exportSetupJson(false);
        const setupPath = joinPath(tempDir, 'smoke-setup.json');
        const setupSave = await saveNativeBinaryFile('json', setupText, 'smoke-setup.json', setupPath);
        await reportSmokeStep('smoke-file-io-done');

        const openedReplay = await openNativeReplayFile(replayPath);
        if (openedReplay.cancelled || !openedReplay.data || openedReplay.data.byteLength !== replayExport.byteLength) {
          throw new Error('Native open .fs01replay roundtrip mismatch');
        }
        const importedReplay = await store.replay.importReplayFile(openedReplay.data, openedReplay.fileName);
        await store.replay.exitImportedReplay();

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
        await reportSmokeStep('smoke-roundtrip-done');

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
        await reportSmokeStep('smoke-compare-done');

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
        await reportSmokeStep('smoke-graphics-done');

        const report = {
          mode: 'e2e',
          ok:
            store.bootError() === null
            && pageErrors.length === 0
            && consoleErrors.length === 0
            && swRegistrations === 0
            && applied
            && parquetSave.saved
            && replaySave.saved
            && csvSave.saved
            && setupSave.saved
            && parquetOpenRejectedCode === 'E_UNSUPPORTED'
            && csvOpenRejectedCode === 'E_UNSUPPORTED'
            && presetCompareCheck.ok
            && graphicsCheck.ok,
          hostInfo,
          milestones,
          gpuProbe,
          serviceWorkerRegistrations: swRegistrations,
          swCheckTimedOut,
          offlineChecks,
          presetCompareCheck,
          graphicsCheck,
          nativeSweep: {
            backend: store.sweep.isNativeBackend() ? 'tauri-hybrid-rayon' : 'unavailable',
            runId: sweepRes.runId,
            completedCount: sweepRes.completedCount,
            elapsedMs: sweepElapsedMs,
          },
          fileIo: {
            parquetSave,
            replaySave,
            csvSave,
            setupSave,
            importedReplaySampleCount: importedReplay.sampleCount,
            parquetOpenRejectedCode,
            csvOpenRejectedCode,
          },
          bootError: store.bootError(),
          consoleErrors,
          pageErrors,
        };

        await reportSmokeStep('smoke-finish');
        await finishDesktopSmoke(report, report.ok ? 0 : 1);
      }
    } catch (err) {
      await reportSmokeStep(`smoke-error:${summarizeSmokeError(err)}`);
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
      try {
        await finishDesktopSmoke(report, 1);
      } catch (finishErr) {
        origError('[fs01-smoke] finishDesktopSmoke failed:', finishErr);
        await reportSmokeStep(`smoke-error:finish-failed:${summarizeSmokeError(finishErr)}`);
      }
    }
  })();
}
