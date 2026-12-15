import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../..');

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

type ProbeCropResult = {
  readonly viewportCrop: Rect;
  readonly innerCrop: Rect;
  readonly scale: number;
  readonly rawScaleX: number;
  readonly rawScaleY: number;
  readonly anisotropicRatio: number;
};

type ProbeClassificationResult = {
  readonly label: 'loader-mask' | 'blank-stage-floor' | 'rendered-3d-car';
  readonly metrics: Readonly<Record<string, number>>;
};

type ProbeViewportFrameResult = {
  readonly label: 'loader-mask' | 'blank-stage-floor' | 'rendered-3d-car';
  readonly imageSize: { readonly width: number; readonly height: number };
  readonly viewportCrop: Rect;
  readonly crop: Rect;
  readonly metrics: Readonly<Record<string, number>>;
};

type ProbeTimelineFrame = {
  readonly index: number;
  readonly file: string;
  readonly receivedMs: number;
  readonly compositorSpawnMs?: number | null;
  readonly classification: 'loader-mask' | 'blank-stage-floor' | 'rendered-3d-car';
};

type ProbeTimelineSummary = {
  readonly count: number;
  readonly postShellFrameCount: number;
  readonly postUnveilFrameCount: number;
  readonly classificationCounts: Readonly<Record<string, number>>;
  readonly dropped: number;
  readonly zeroDroppedFrames: boolean;
  readonly maxGapMs: number | null;
  readonly maxReceivedGapMs: number | null;
  readonly zeroNewFrameWindowMs: number;
  readonly receivedZeroNewFrameWindowMs: number;
  readonly unveilBoundaryMaxGapMs: number | null;
  readonly unveilBoundaryMaxGapLimitMs: number;
  readonly unveilBoundaryGapOk: boolean;
  readonly blank3dFrameCount: number;
  readonly first3dFrameIndex: number | null;
  readonly first3dFrameMs: number | null;
  readonly first3dCompositorSpawnMs: number | null;
  readonly appReadyAfterFirstFrameFence: boolean;
  readonly appReadyNotBeforeFirst3d: boolean;
};

type ProbeHostRevealCheck = {
  readonly ok: boolean;
  readonly status: 'verified' | 'unreported' | 'missing' | 'failed';
  readonly revealMs: number | null;
  readonly sourceField: string | null;
  readonly hostToSpawnOffsetMs: number;
  readonly fenceToRevealMs: number | null;
  readonly postRevealToFirst3dMs: number | null;
  readonly errors: readonly string[];
};

type ProbeRunVerdict = {
  readonly ok: boolean;
  readonly outcome: 'captured' | 'failed';
  readonly failures: readonly string[];
  readonly revealCheck: ProbeHostRevealCheck;
};

type ProbeCollector = {
  readonly frames: ReadonlyArray<{
    readonly index: number;
    readonly file: string;
    readonly receivedMs: number;
    readonly compositorSpawnMs: number | null;
    readonly writeError?: string;
  }>;
  readonly screencast: {
    readonly received: number;
    readonly dropped: number;
    readonly errors: ReadonlyArray<{ readonly reason: string; readonly message: string }>;
  };
  readonly onFrame: (params: {
    readonly data?: string;
    readonly sessionId?: number;
    readonly metadata?: {
      readonly timestamp?: number;
      readonly deviceWidth?: number;
      readonly deviceHeight?: number;
    };
  }) => void;
  readonly flush: () => Promise<void>;
};

type ProbeModule = {
  readonly CAPTURE_TIMEOUT_MS: number;
  readonly POST_3D_SETTLE_MS: number;
  readonly SCREENCAST_COMMIT_SLACK_MS: number;
  readonly UNVEIL_BOUNDARY_MAX_GAP_MS: number;
  readonly readJpegDimensions: (input: Uint8Array) => { readonly width: number; readonly height: number; readonly sof: number };
  readonly decodeJpegRgb: (input: Uint8Array, cropRect?: Rect | null) => {
    readonly width: number;
    readonly height: number;
    readonly cropX: number;
    readonly cropY: number;
    readonly cropWidth: number;
    readonly cropHeight: number;
    readonly data: Uint8Array;
  };
  readonly resolveViewportCrop: (
    imageWidth: number,
    imageHeight: number,
    options?: {
      readonly windowSize?: { readonly width: number; readonly height: number };
      readonly metadataDeviceWidth?: number;
      readonly metadataDeviceHeight?: number;
      readonly viewportRect?: Rect;
    },
  ) => ProbeCropResult;
  readonly classifyRgbRegion: (rgb: Uint8Array, width: number, height: number) => ProbeClassificationResult;
  readonly classifyViewportFrame: (
    jpegBuffer: Uint8Array,
    options?: {
      readonly windowSize?: { readonly width: number; readonly height: number };
      readonly viewportRect?: Rect;
    },
  ) => ProbeViewportFrameResult;
  readonly shouldBringProbePageToFront: (
    summary: {
      readonly href?: string;
      readonly readyState?: string;
      readonly fallback?: boolean;
      readonly marks?: ReadonlyArray<{ readonly n?: string; readonly name?: string }>;
    } | null,
    options?: { readonly alreadyBroughtToFront?: boolean },
  ) => boolean;
  readonly createScreencastFrameCollector: (options?: {
    readonly maxFrames?: number;
    readonly writeFrameAsync?: (filename: string, payload: Buffer) => Promise<void> | void;
    readonly ackFrame?: (sessionId: number) => Promise<void> | void;
    readonly onError?: (message: string) => void;
    readonly nowMs?: () => number;
    readonly spawnEpochMs?: number;
  }) => ProbeCollector;
  readonly evaluateFrameTimeline: (
    frames: readonly ProbeTimelineFrame[],
    marksSpawn?: Record<string, { readonly pageMs?: number; readonly spawnMs?: number }>,
    options?: {
      readonly screencastCommitSlackMs?: number;
      readonly unveilBoundaryMaxGapMs?: number;
      readonly dropped?: number;
    },
  ) => ProbeTimelineSummary;
  readonly buildHostWindowRevealPayload: (
    hostMilestoneRecord: Record<string, unknown> | null | undefined,
    win32WindowVisibleMs?: number | null,
  ) => Record<string, unknown> | null;
  readonly validateHostWindowRevealTiming: (
    revealTiming: Record<string, unknown> | null | undefined,
    marksSpawn?: Record<string, { readonly pageMs?: number; readonly spawnMs?: number }>,
    framesSummary?: Partial<ProbeTimelineSummary> | null,
    options?: {
      readonly requireRevealTimestamp?: boolean;
      readonly clockSkewToleranceMs?: number;
      readonly maxPostRevealToFirst3dMs?: number;
      readonly deferredNoHwGpu?: boolean;
    },
  ) => ProbeHostRevealCheck;
  readonly evaluateProbeRun: (
    run: Record<string, unknown> | null,
    options?: { readonly requireRevealTimestamp?: boolean },
  ) => ProbeRunVerdict;
};

type R5DesktopModule = {
  readonly SHELL_READY_P95_LIMIT_MS: number;
  readonly APP_READY_P95_LIMIT_MS: number;
  readonly validateDesktopHostMilestones: (
    hm: Record<string, unknown> | null | undefined,
    label: string,
  ) => {
    readonly spawnToShellReadyMs: number;
    readonly spawnToGpuContextReadyMs: number;
    readonly spawnToFirstFrameFenceMs: number;
    readonly spawnToAppReadyMs: number;
    readonly spawnToWindowRevealedMs: number | null;
    readonly webShellReadyMs: number;
    readonly webFirstFrameFenceMs: number;
    readonly webAppReadyMs: number;
    readonly bootFailed: boolean;
  };
  readonly buildWindowsSmokeWebView2Args: (options?: { readonly forceSoftwareGl?: boolean }) => string;
  readonly resolveWindowsSmokeSoftwareGl: (
    args?: {
      readonly forceSoftwareGpu?: boolean;
      readonly hwGpu?: boolean;
      readonly requireHwGpu?: boolean;
    },
    env?: Readonly<Record<string, string | undefined>>,
  ) => boolean;
  readonly buildDesktopLaunchEnv: (options?: {
    readonly platform?: string;
    readonly mode?: string;
    readonly reportPath?: string;
    readonly tempDir?: string;
    readonly useXvfb?: boolean;
    readonly forceSoftwareGl?: boolean;
    readonly extraEnv?: Readonly<Record<string, string>>;
  }) => {
    readonly baseEnv: Readonly<Record<string, string>>;
    readonly stripEnvKeys: readonly string[];
    readonly webview2UserDataDir: string | null;
  };
  readonly detectSoftwareGpuRun: (
    report: Record<string, unknown>,
    launchOpts?: { readonly useXvfb?: boolean; readonly forceSoftwareGl?: boolean },
  ) => {
    readonly softwareGpu: boolean;
    readonly reasons: readonly string[];
    readonly renderer: string | null;
  };
};

type R4WorkbenchGateResult = {
  readonly ok: boolean;
  readonly causalOrderOk: boolean;
  readonly presentedOk: boolean;
  readonly fenceToAppReadyMs: number | null;
  readonly errors: readonly string[];
};

type R4WorkbenchModule = {
  readonly WARM_RELOAD_HW_GPU_APP_BUDGET_MS: number;
  readonly validateWorkbenchBootMilestones: (input?: {
    readonly shellReadyMs?: number | null;
    readonly firstFrameFenceMs?: number | null;
    readonly appReadyMs?: number | null;
    readonly appReadyState?: {
      readonly appReady?: boolean;
      readonly presenting?: boolean;
      readonly drawCalls?: number | null;
    } | null;
    readonly shellBudgetMs?: number | null;
    readonly appBudgetMs?: number | null;
    readonly maxFenceToAppReadyGapMs?: number | null;
  }) => R4WorkbenchGateResult;
  readonly evaluateColdBootGate: (input?: {
    readonly shellReadySamples?: readonly number[];
    readonly expectedRounds?: number;
    readonly shellReadyMs?: number | null;
    readonly firstFrameFenceMs?: number | null;
    readonly appReadyMs?: number | null;
    readonly appReadyState?: {
      readonly appReady?: boolean;
      readonly presenting?: boolean;
      readonly drawCalls?: number | null;
    } | null;
    readonly maxFenceToAppReadyGapMs?: number | null;
  }) => R4WorkbenchGateResult;
  readonly evaluateWarmReloadGate: (input?: {
    readonly shellReadyMs?: number | null;
    readonly firstFrameFenceMs?: number | null;
    readonly appReadyMs?: number | null;
    readonly appReadyState?: {
      readonly appReady?: boolean;
      readonly presenting?: boolean;
      readonly drawCalls?: number | null;
    } | null;
    readonly shellBudgetMs?: number | null;
    readonly appBudgetMs?: number | null;
    readonly maxFenceToAppReadyGapMs?: number | null;
  }) => R4WorkbenchGateResult;
};

async function importToolModule<T>(relPathFromTest: string): Promise<T> {
  const moduleUrl = new URL(relPathFromTest, import.meta.url).href;
  const loaded: unknown = await import(moduleUrl);
  return loaded as T;
}

function encodeBaselineBlockJpeg(
  width: number,
  height: number,
  blockRgb: (bx: number, by: number) => readonly [number, number, number],
): Uint8Array {
  const out: number[] = [];
  const pushU16 = (v: number) => {
    out.push((v >> 8) & 0xff, v & 0xff);
  };

  out.push(0xff, 0xd8);

  out.push(0xff, 0xdb);
  pushU16(2 + 1 + 64);
  out.push(0x00);
  for (let i = 0; i < 64; i += 1) out.push(1);

  out.push(0xff, 0xc0);
  pushU16(2 + 6 + 3 * 3);
  out.push(8);
  pushU16(height);
  pushU16(width);
  out.push(3);
  out.push(1, 0x11, 0);
  out.push(2, 0x11, 0);
  out.push(3, 0x11, 0);

  out.push(0xff, 0xc4);
  pushU16(2 + 1 + 16 + 12);
  out.push(0x00);
  const dcCounts = [0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const c of dcCounts) out.push(c);
  for (let s = 0; s < 12; s += 1) out.push(s);

  out.push(0xff, 0xc4);
  pushU16(2 + 1 + 16 + 1);
  out.push(0x10);
  const acCounts = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const c of acCounts) out.push(c);
  out.push(0x00);

  out.push(0xff, 0xda);
  pushU16(2 + 1 + 3 * 2 + 3);
  out.push(3);
  out.push(1, 0x00);
  out.push(2, 0x00);
  out.push(3, 0x00);
  out.push(0, 63, 0);

  let bitBuf = 0;
  let bitLen = 0;
  const writeBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bitBuf = (bitBuf << 1) | ((val >>> i) & 1);
      bitLen += 1;
      if (bitLen === 8) {
        out.push(bitBuf);
        if (bitBuf === 0xff) out.push(0x00);
        bitBuf = 0;
        bitLen = 0;
      }
    }
  };

  const encodeDc = (diff: number) => {
    const absVal = Math.abs(diff);
    let size = 0;
    let tmp = absVal;
    while (tmp > 0) {
      size += 1;
      tmp >>= 1;
    }
    writeBits(size, 4);
    if (size > 0) {
      const encoded = diff < 0 ? diff + ((1 << size) - 1) : diff;
      writeBits(encoded, size);
    }
    writeBits(0, 1);
  };

  const cols = Math.ceil(width / 8);
  const rows = Math.ceil(height / 8);
  const prevDc = [0, 0, 0];

  for (let by = 0; by < rows; by += 1) {
    for (let bx = 0; bx < cols; bx += 1) {
      const [r, g, b] = blockRgb(bx, by);
      const yVal = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
      const cbVal = Math.max(0, Math.min(255, Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b)));
      const crVal = Math.max(0, Math.min(255, Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b)));
      const channels = [yVal, cbVal, crVal];
      for (let c = 0; c < 3; c += 1) {
        const dc = (channels[c]! - 128) * 8;
        encodeDc(dc - prevDc[c]!);
        prevDc[c] = dc;
      }
    }
  }

  if (bitLen > 0) {
    const pad = 8 - bitLen;
    writeBits((1 << pad) - 1, pad);
  }
  out.push(0xff, 0xd9);
  return new Uint8Array(out);
}

function buildValidDesktopHostMilestones(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    spawnToShellReadyMs: 210.4,
    spawnToGpuContextReadyMs: 360.2,
    spawnToFirstFrameFenceMs: 920.5,
    spawnToAppReadyMs: 948.1,
    webShellReadyMs: 112.2,
    webFirstFrameFenceMs: 815.6,
    webAppReadyMs: 842.9,
    bootFailed: false,
    deferredNoHwGpu: false,
    ...overrides,
  };
}

describe('Class 3A: tools/first-frame-probe/probe.mjs pure helpers and H13/M12 guards', () => {
  it('decodes baseline JPEG dimensions and RGB crops accurately and classifies all three viewport frame states', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    const blankJpeg = encodeBaselineBlockJpeg(256, 192, () => [17, 18, 20]);
    const loaderJpeg = encodeBaselineBlockJpeg(256, 192, (bx, by) => {
      if (bx >= 14 && bx <= 17 && by >= 10 && by <= 13) return [214, 148, 36];
      return [17, 18, 20];
    });
    const carJpeg = encodeBaselineBlockJpeg(256, 192, (bx, by) => (
      (bx + by) % 2 === 0 ? [28, 30, 34] : [188, 194, 206]
    ));

    expect(probe.readJpegDimensions(blankJpeg)).toEqual({ width: 256, height: 192, sof: 0xc0 });
    expect(() => probe.readJpegDimensions(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toThrow(/Invalid JPEG header/);

    const decodedBlank = probe.decodeJpegRgb(blankJpeg, { x: 16, y: 16, width: 64, height: 48 });
    expect(decodedBlank.cropWidth).toBe(64);
    expect(decodedBlank.cropHeight).toBe(48);
    expect(decodedBlank.data.length).toBe(64 * 48 * 3);
    expect(Math.abs(decodedBlank.data[0]! - 17)).toBeLessThanOrEqual(2);
    expect(Math.abs(decodedBlank.data[1]! - 18)).toBeLessThanOrEqual(2);
    expect(Math.abs(decodedBlank.data[2]! - 20)).toBeLessThanOrEqual(2);
    expect(() => probe.decodeJpegRgb(new Uint8Array([0xff, 0xd8, 0xff, 0xc2, 0x00, 0x02]))).toThrow();

    const directRgb = new Uint8Array(64 * 48 * 3);
    for (let i = 0; i < directRgb.length; i += 3) {
      directRgb[i] = 17;
      directRgb[i + 1] = 18;
      directRgb[i + 2] = 20;
    }
    expect(probe.classifyRgbRegion(directRgb, 64, 48).label).toBe('blank-stage-floor');

    const fullRect: Rect = { x: 0, y: 0, width: 256, height: 192 };
    const fullOpts = { windowSize: { width: 256, height: 192 }, viewportRect: fullRect };
    expect(probe.classifyViewportFrame(blankJpeg, fullOpts).label).toBe('blank-stage-floor');
    expect(probe.classifyViewportFrame(loaderJpeg, fullOpts).label).toBe('loader-mask');
    expect(probe.classifyViewportFrame(carJpeg, fullOpts).label).toBe('rendered-3d-car');
  });

  it('preserves viewport aspect ratio under anisotropic image-to-window mismatches in resolveViewportCrop', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    const rect1080: Rect = { x: 0, y: 44, width: 1220, height: 665 };
    const origAspect1080 = rect1080.width / rect1080.height;
    const crop1080 = probe.resolveViewportCrop(1280, 800, {
      windowSize: { width: 1920, height: 1080 },
      viewportRect: rect1080,
    });
    const croppedAspect1080 = crop1080.viewportCrop.width / crop1080.viewportCrop.height;
    expect(Math.abs(croppedAspect1080 - origAspect1080) / origAspect1080).toBeLessThan(0.005);
    expect(crop1080.viewportCrop).toEqual({ x: 0, y: 29, width: 813, height: 443 });
    expect(crop1080.anisotropicRatio).toBeGreaterThan(1.1);

    const rect900: Rect = { x: 0, y: 40, width: 915, height: 554 };
    const origAspect900 = rect900.width / rect900.height;
    const crop900 = probe.resolveViewportCrop(1280, 720, {
      windowSize: { width: 1440, height: 900 },
      viewportRect: rect900,
    });
    const croppedAspect900 = crop900.viewportCrop.width / crop900.viewportCrop.height;
    expect(Math.abs(croppedAspect900 - origAspect900) / origAspect900).toBeLessThan(0.005);
    expect(crop900.viewportCrop).toEqual({ x: 0, y: 32, width: 732, height: 443 });

    const isoCrop = probe.resolveViewportCrop(1280, 800, {
      windowSize: { width: 1440, height: 900 },
      viewportRect: rect900,
    });
    expect(isoCrop.anisotropicRatio).toBe(1);
    expect(isoCrop.viewportCrop).toEqual({ x: 0, y: 36, width: 813, height: 492 });

    expect(() => probe.resolveViewportCrop(0, 800, {})).toThrow(/Invalid image dimensions/);
  });

  it('rejects early Page.bringToFront during interactive HTML boot before causal milestones fire (H13)', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    expect(
      probe.shouldBringProbePageToFront({
        href: 'http://tauri.localhost/',
        readyState: 'interactive',
        fallback: false,
        marks: [],
      }),
    ).toBe(false);

    expect(
      probe.shouldBringProbePageToFront({
        href: 'http://tauri.localhost/',
        readyState: 'complete',
        fallback: false,
        marks: [{ n: 'fs01-shell-ready' }, { n: 'fs01-gpu-context-ready' }],
      }),
    ).toBe(false);

    expect(
      probe.shouldBringProbePageToFront({
        href: 'http://tauri.localhost/',
        readyState: 'complete',
        fallback: true,
        marks: [{ n: 'fs01-first-frame-fence' }],
      }),
    ).toBe(true);

    expect(
      probe.shouldBringProbePageToFront({
        href: 'http://tauri.localhost/',
        readyState: 'complete',
        fallback: false,
        marks: [{ n: 'fs01-app-ready' }],
      }),
    ).toBe(true);

    expect(
      probe.shouldBringProbePageToFront({
        href: 'http://tauri.localhost/',
        readyState: 'interactive',
        fallback: true,
        marks: [{ n: 'fs01-boot-failed' }],
      }),
    ).toBe(true);

    expect(
      probe.shouldBringProbePageToFront(
        {
          href: 'http://tauri.localhost/',
          readyState: 'complete',
          fallback: false,
          marks: [{ n: 'fs01-first-frame-fence' }],
        },
        { alreadyBroughtToFront: true },
      ),
    ).toBe(false);

    expect(
      probe.shouldBringProbePageToFront({
        href: 'about:blank',
        readyState: 'complete',
        fallback: false,
        marks: [{ n: 'fs01-first-frame-fence' }],
      }),
    ).toBe(false);
  });

  it('acks screencast frames immediately before async disk writes settle and surfaces write errors (H13)', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    const events: string[] = [];
    const errors: string[] = [];
    let releaseFirstWrite: (() => void) | null = null;
    const collector = probe.createScreencastFrameCollector({
      maxFrames: 2,
      nowMs: () => 500,
      spawnEpochMs: 1000,
      ackFrame: (sessionId) => {
        events.push(`ack:${sessionId}`);
      },
      writeFrameAsync: async (filename) => {
        events.push(`write-start:${filename}`);
        if (filename.startsWith('0000-')) {
          await new Promise<void>((resolvePromise) => {
            releaseFirstWrite = resolvePromise;
          });
          events.push(`write-done:${filename}`);
          return;
        }
        throw new Error('disk full');
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });

    const tinyBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    collector.onFrame({ sessionId: 101, data: tinyBase64, metadata: { timestamp: 1.5, deviceWidth: 1280, deviceHeight: 800 } });
    expect(events[0]).toBe('ack:101');
    expect(events.some((e) => e.startsWith('write-done:'))).toBe(false);

    collector.onFrame({ sessionId: 102, data: tinyBase64, metadata: { timestamp: 1.516, deviceWidth: 1280, deviceHeight: 800 } });
    collector.onFrame({ sessionId: 103, data: tinyBase64, metadata: { timestamp: 1.532, deviceWidth: 1280, deviceHeight: 800 } });

    expect(collector.screencast.received).toBe(3);
    expect(collector.frames.length).toBe(2);
    expect(collector.screencast.dropped).toBe(1);
    expect(events).toContain('ack:102');
    expect(events).toContain('ack:103');

    await Promise.resolve();
    expect(releaseFirstWrite).not.toBeNull();
    releaseFirstWrite!();
    await collector.flush();

    expect(events).toContain('write-done:0000-000500ms.jpg');
    expect(errors.some((e) => e.includes('disk full'))).toBe(true);

    const probeSource = readFileSync(resolve(REPO_ROOT, 'tools/first-frame-probe/probe.mjs'), 'utf8');
    expect(probeSource).not.toContain('|| !value.fallback');
    const liveLoopMatch = probeSource.match(/while\s*\(performance\.now\(\)\s*<\s*captureDeadline\)[\s\S]*?Page\.stopScreencast/);
    expect(liveLoopMatch).not.toBeNull();
    expect(liveLoopMatch![0]).not.toMatch(/\breadFileSync\b|\bwriteFileSync\b|\bclassifyViewportFrame\b|\bdecodeJpegRgb\b/);
  });

  it('keeps zeroNewFrameWindowMs uninflated by Node stalls and rejects dropped frames or unveil-boundary gaps', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    const baseMarks = {
      shellReady: { pageMs: 120, spawnMs: 900 },
      firstFrameFence: { pageMs: 300, spawnMs: 1080 },
      appReady: { pageMs: 312, spawnMs: 1092 },
    };

    const cleanFrames: readonly ProbeTimelineFrame[] = [
      { index: 0, file: 'frames/0.jpg', receivedMs: 910, compositorSpawnMs: 910, classification: 'loader-mask' },
      { index: 1, file: 'frames/1.jpg', receivedMs: 1210, compositorSpawnMs: 1070, classification: 'loader-mask' },
      { index: 2, file: 'frames/2.jpg', receivedMs: 1226, compositorSpawnMs: 1086, classification: 'rendered-3d-car' },
      { index: 3, file: 'frames/3.jpg', receivedMs: 1242, compositorSpawnMs: 1102, classification: 'rendered-3d-car' },
    ];
    const cleanSummary = probe.evaluateFrameTimeline(cleanFrames, baseMarks, { dropped: 0 });
    expect(cleanSummary.zeroNewFrameWindowMs).toBe(160);
    expect(cleanSummary.receivedZeroNewFrameWindowMs).toBe(300);
    expect(cleanSummary.dropped).toBe(0);
    expect(cleanSummary.zeroDroppedFrames).toBe(true);
    expect(cleanSummary.unveilBoundaryMaxGapMs).toBe(16);
    expect(cleanSummary.unveilBoundaryGapOk).toBe(true);
    expect(cleanSummary.appReadyAfterFirstFrameFence).toBe(true);
    expect(cleanSummary.appReadyNotBeforeFirst3d).toBe(true);

    const droppedSummary = probe.evaluateFrameTimeline(cleanFrames, baseMarks, { dropped: 1 });
    expect(droppedSummary.zeroDroppedFrames).toBe(false);
    expect(droppedSummary.dropped).toBe(1);

    const unveilStallFrames: readonly ProbeTimelineFrame[] = [
      { index: 0, file: 'frames/0.jpg', receivedMs: 910, compositorSpawnMs: 910, classification: 'loader-mask' },
      { index: 1, file: 'frames/1.jpg', receivedMs: 1070, compositorSpawnMs: 1070, classification: 'loader-mask' },
      { index: 2, file: 'frames/2.jpg', receivedMs: 1150, compositorSpawnMs: 1150, classification: 'rendered-3d-car' },
    ];
    const unveilStallSummary = probe.evaluateFrameTimeline(unveilStallFrames, baseMarks, { dropped: 0 });
    expect(unveilStallSummary.unveilBoundaryMaxGapMs).toBe(80);
    expect(unveilStallSummary.unveilBoundaryGapOk).toBe(false);

    const tight120HzSkip = probe.evaluateFrameTimeline(
      [
        { index: 0, file: 'frames/0.jpg', receivedMs: 2037, compositorSpawnMs: 2037, classification: 'loader-mask' },
        { index: 1, file: 'frames/1.jpg', receivedMs: 2061, compositorSpawnMs: 2061, classification: 'rendered-3d-car' },
      ],
      {
        shellReady: { pageMs: 200, spawnMs: 600 },
        firstFrameFence: { pageMs: 1630, spawnMs: 2030 },
        appReady: { pageMs: 1645, spawnMs: 2045 },
      },
      { dropped: 0, unveilBoundaryMaxGapMs: 15 },
    );
    expect(tight120HzSkip.unveilBoundaryMaxGapMs).toBe(24);
    expect(tight120HzSkip.unveilBoundaryGapOk).toBe(false);

    const invertedMarksSummary = probe.evaluateFrameTimeline(cleanFrames, {
      shellReady: { pageMs: 120, spawnMs: 900 },
      firstFrameFence: { pageMs: 312, spawnMs: 1092 },
      appReady: { pageMs: 300, spawnMs: 1080 },
    });
    expect(invertedMarksSummary.appReadyAfterFirstFrameFence).toBe(false);
    expect(invertedMarksSummary.appReadyNotBeforeFirst3d).toBe(false);
  });

  it('validates host window-reveal ordering across camelCase, snake_case, and win32 fields', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    const marks = {
      shellReady: { pageMs: 200, spawnMs: 600 },
      firstFrameFence: { pageMs: 1630, spawnMs: 2030 },
      appReady: { pageMs: 1645, spawnMs: 2045 },
    };
    const framesSummary = { first3dCompositorSpawnMs: 2060 };

    expect(probe.validateHostWindowRevealTiming(null, marks, framesSummary)).toMatchObject({
      ok: true,
      status: 'unreported',
      revealMs: null,
    });
    expect(
      probe.validateHostWindowRevealTiming(null, marks, framesSummary, { requireRevealTimestamp: true }),
    ).toMatchObject({
      ok: false,
      status: 'missing',
    });

    const earlyReveal = probe.validateHostWindowRevealTiming(
      { win32WindowVisibleMs: 421 },
      marks,
      framesSummary,
    );
    expect(earlyReveal.ok).toBe(false);
    expect(earlyReveal.status).toBe('failed');
    expect(earlyReveal.errors.some((e) => e.includes('preceded firstFrameFence'))).toBe(true);

    const earlyRustSnakeCase = probe.validateHostWindowRevealTiming(
      { spawn_to_window_revealed_ms: 1200, spawn_to_first_frame_fence_ms: 2030 },
      marks,
      framesSummary,
    );
    expect(earlyRustSnakeCase.ok).toBe(false);

    const postRevealFreeze = probe.validateHostWindowRevealTiming(
      { spawnToWindowRevealedMs: 2035 },
      marks,
      { first3dCompositorSpawnMs: 2550 },
    );
    expect(postRevealFreeze.ok).toBe(false);
    expect(postRevealFreeze.errors.some((e) => e.includes('post-reveal lag'))).toBe(true);

    const validReveal = probe.validateHostWindowRevealTiming(
      { spawnToWindowRevealedMs: 2036, spawnToFirstFrameFenceMs: 2030 },
      marks,
      framesSummary,
    );
    expect(validReveal.ok).toBe(true);
    expect(validReveal.status).toBe('verified');
    expect(validReveal.sourceField).toBe('spawnToWindowRevealedMs');
    expect(validReveal.fenceToRevealMs).toBe(6);
    expect(validReveal.postRevealToFirst3dMs).toBe(24);

    const swGpuShellReveal = probe.validateHostWindowRevealTiming(
      { windowRevealedMs: 620, deferredNoHwGpu: true },
      marks,
      { first3dCompositorSpawnMs: 4200 },
    );
    expect(swGpuShellReveal.ok).toBe(true);
    expect(swGpuShellReveal.status).toBe('verified');

    expect(
      probe.validateHostWindowRevealTiming({ spawnToWindowRevealedMs: Number.NaN }, marks, framesSummary).ok,
    ).toBe(false);
  });

  it('never swallows run.errors, screencast errors, dropped frames, unveil gaps, or bad reveal ordering in evaluateProbeRun', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    const baseMarks = {
      shellReady: { pageMs: 120, spawnMs: 900 },
      firstFrameFence: { pageMs: 300, spawnMs: 1080 },
      appReady: { pageMs: 312, spawnMs: 1092 },
    };
    const cleanFrames: readonly ProbeTimelineFrame[] = [
      { index: 0, file: 'frames/0.jpg', receivedMs: 910, compositorSpawnMs: 910, classification: 'loader-mask' },
      { index: 1, file: 'frames/1.jpg', receivedMs: 1070, compositorSpawnMs: 1070, classification: 'loader-mask' },
      { index: 2, file: 'frames/2.jpg', receivedMs: 1086, compositorSpawnMs: 1086, classification: 'rendered-3d-car' },
    ];
    const cleanSummary = probe.evaluateFrameTimeline(cleanFrames, baseMarks, { dropped: 0 });
    const baseRun = {
      outcome: 'started',
      errors: [] as string[],
      screencast: { errors: [] as unknown[] },
      presentationSummary: { persistedWorkspaceMode: 'rig', workspaceMode: 'rig' },
      marksSpawn: baseMarks,
      framesSummary: cleanSummary,
      hostWindowReveal: { spawnToWindowRevealedMs: 1084 },
    };

    expect(probe.evaluateProbeRun(baseRun)).toMatchObject({ ok: true, outcome: 'captured', failures: [] });

    const withRunErrors = probe.evaluateProbeRun({
      ...baseRun,
      errors: ['final screenshot: CDP command timed out'],
    });
    expect(withRunErrors.ok).toBe(false);
    expect(withRunErrors.outcome).toBe('failed');
    expect(withRunErrors.failures).toContain('final screenshot: CDP command timed out');

    const withScreencastErrors = probe.evaluateProbeRun({
      ...baseRun,
      screencast: { errors: [{ reason: 'ack', message: 'closed' }] },
    });
    expect(withScreencastErrors.ok).toBe(false);

    const withDroppedFrames = probe.evaluateProbeRun({
      ...baseRun,
      framesSummary: probe.evaluateFrameTimeline(cleanFrames, baseMarks, { dropped: 2 }),
    });
    expect(withDroppedFrames.ok).toBe(false);
    expect(withDroppedFrames.failures.some((f) => f.includes('dropped=2'))).toBe(true);

    const withUnveilGap = probe.evaluateProbeRun({
      ...baseRun,
      framesSummary: probe.evaluateFrameTimeline(
        [
          { index: 0, file: 'frames/0.jpg', receivedMs: 1000, compositorSpawnMs: 1000, classification: 'loader-mask' },
          { index: 1, file: 'frames/1.jpg', receivedMs: 1095, compositorSpawnMs: 1095, classification: 'rendered-3d-car' },
        ],
        baseMarks,
        { dropped: 0 },
      ),
    });
    expect(withUnveilGap.ok).toBe(false);
    expect(withUnveilGap.failures.some((f) => f.includes('unveilBoundaryMaxGapMs'))).toBe(true);

    const withEarlyReveal = probe.evaluateProbeRun({
      ...baseRun,
      hostWindowReveal: { spawnToWindowRevealedMs: 421 },
    });
    expect(withEarlyReveal.ok).toBe(false);
    expect(withEarlyReveal.failures.some((f) => f.includes('preceded firstFrameFence'))).toBe(true);

    const missingRevealRequired = probe.evaluateProbeRun(
      {
        ...baseRun,
        hostWindowReveal: null,
      },
      { requireRevealTimestamp: true },
    );
    expect(missingRevealRequired.ok).toBe(false);
    expect(missingRevealRequired.outcome).toBe('failed');
    expect(missingRevealRequired.revealCheck.status).toBe('missing');
    expect(missingRevealRequired.failures.some((f) => f.includes('missing required host window reveal timestamp'))).toBe(true);

    const partialNoRevealRequired = probe.evaluateProbeRun(
      {
        ...baseRun,
        hostWindowReveal: probe.buildHostWindowRevealPayload({
          spawnToShellReadyMs: 830,
          spawnToFirstFrameFenceMs: 1010,
          spawnToWindowRevealedMs: null,
        }),
      },
      { requireRevealTimestamp: true },
    );
    expect(partialNoRevealRequired.ok).toBe(false);
    expect(partialNoRevealRequired.revealCheck.status).toBe('missing');
  });

  it('aligns Rust host clock against Node spawn clock without masking early host or Win32 reveals', async () => {
    const probe = await importToolModule<ProbeModule>('../../../tools/first-frame-probe/probe.mjs');

    expect(probe.buildHostWindowRevealPayload(null, null)).toBeNull();
    const mergedPayload = probe.buildHostWindowRevealPayload(
      {
        spawnToShellReadyMs: 530.123,
        spawnToGpuContextReadyMs: 910.456,
        spawnToFirstFrameFenceMs: 1960.0,
        spawnToWindowRevealedMs: 1968.0,
        spawnToAppReadyMs: 1982.0,
        deferredNoHwGpu: false,
      },
      2042.345,
    );
    expect(mergedPayload).toEqual({
      spawnToWindowRevealedMs: 1968,
      spawnToFirstFrameFenceMs: 1960,
      spawnToShellReadyMs: 530.12,
      spawnToGpuContextReadyMs: 910.46,
      spawnToAppReadyMs: 1982,
      deferredNoHwGpu: false,
      win32WindowVisibleMs: 2042.35,
    });

    const marks = {
      shellReady: { pageMs: 200, spawnMs: 600 },
      firstFrameFence: { pageMs: 1630, spawnMs: 2030 },
      appReady: { pageMs: 1645, spawnMs: 2045 },
    };
    const framesSummary = { first3dCompositorSpawnMs: 2055 };

    const alignedDual = probe.validateHostWindowRevealTiming(mergedPayload, marks, framesSummary, {
      requireRevealTimestamp: true,
    });
    expect(alignedDual.ok).toBe(true);
    expect(alignedDual.status).toBe('verified');
    expect(alignedDual.hostToSpawnOffsetMs).toBe(70);
    expect(alignedDual.fenceToRevealMs).toBe(8);
    expect(alignedDual.postRevealToFirst3dMs).toBe(17);

    const earlyRustWithOffset = probe.validateHostWindowRevealTiming(
      {
        spawnToShellReadyMs: 530,
        spawnToFirstFrameFenceMs: 1960,
        spawnToWindowRevealedMs: 1950,
        win32WindowVisibleMs: 2042,
      },
      marks,
      framesSummary,
      { requireRevealTimestamp: true },
    );
    expect(earlyRustWithOffset.ok).toBe(false);
    expect(earlyRustWithOffset.errors.some((e) => e.includes('preceded host firstFrameFence'))).toBe(true);

    const earlyWin32DespiteValidRust = probe.validateHostWindowRevealTiming(
      {
        spawnToShellReadyMs: 530,
        spawnToFirstFrameFenceMs: 1960,
        spawnToWindowRevealedMs: 1968,
        win32WindowVisibleMs: 1995,
      },
      marks,
      framesSummary,
      { requireRevealTimestamp: true },
    );
    expect(earlyWin32DespiteValidRust.ok).toBe(false);
    expect(earlyWin32DespiteValidRust.errors.some((e) => e.includes('win32WindowVisibleMs'))).toBe(true);

    const laggedPostReveal = probe.validateHostWindowRevealTiming(
      mergedPayload,
      marks,
      { first3dCompositorSpawnMs: 2200 },
      { requireRevealTimestamp: true },
    );
    expect(laggedPostReveal.ok).toBe(false);
    expect(laggedPostReveal.errors.some((e) => e.includes('post-reveal lag'))).toBe(true);

    const cleanFrames: readonly ProbeTimelineFrame[] = [
      { index: 0, file: 'frames/0.jpg', receivedMs: 610, compositorSpawnMs: 610, classification: 'loader-mask' },
      { index: 1, file: 'frames/1.jpg', receivedMs: 2025, compositorSpawnMs: 2025, classification: 'loader-mask' },
      { index: 2, file: 'frames/2.jpg', receivedMs: 2055, compositorSpawnMs: 2055, classification: 'rendered-3d-car' },
    ];
    const cleanTimeline = probe.evaluateFrameTimeline(cleanFrames, marks, { dropped: 0 });
    const fullVerdict = probe.evaluateProbeRun(
      {
        outcome: 'started',
        errors: [],
        screencast: { errors: [] },
        presentationSummary: { persistedWorkspaceMode: 'rig', workspaceMode: 'rig' },
        marksSpawn: marks,
        framesSummary: cleanTimeline,
        hostWindowReveal: mergedPayload,
      },
      { requireRevealTimestamp: true },
    );
    expect(fullVerdict).toMatchObject({
      ok: true,
      outcome: 'captured',
      failures: [],
      revealCheck: {
        ok: true,
        status: 'verified',
        hostToSpawnOffsetMs: 70,
        fenceToRevealMs: 8,
        postRevealToFirst3dMs: 17,
      },
    });
  });
});

describe('Class 3A: tools/verify-r5-desktop.mjs dual-clock milestones and win32 GPU isolation (M3)', () => {
  it('enforces required finite dual-clock timestamps and strict causal order in validateDesktopHostMilestones', async () => {
    const r5 = await importToolModule<R5DesktopModule>('../../../tools/verify-r5-desktop.mjs');

    expect(r5.SHELL_READY_P95_LIMIT_MS).toBe(450);
    expect(r5.APP_READY_P95_LIMIT_MS).toBe(2800);

    const valid = r5.validateDesktopHostMilestones(buildValidDesktopHostMilestones(), 'Valid R5');
    expect(valid).toEqual({
      spawnToShellReadyMs: 210.4,
      spawnToGpuContextReadyMs: 360.2,
      spawnToFirstFrameFenceMs: 920.5,
      spawnToAppReadyMs: 948.1,
      spawnToWindowRevealedMs: null,
      webShellReadyMs: 112.2,
      webFirstFrameFenceMs: 815.6,
      webAppReadyMs: 842.9,
      bootFailed: false,
    });

    const validWithReveal = r5.validateDesktopHostMilestones(
      buildValidDesktopHostMilestones({ spawnToWindowRevealedMs: 932.7 }),
      'Valid Reveal',
    );
    expect(validWithReveal.spawnToWindowRevealedMs).toBe(932.7);

    const requiredFields = [
      'spawnToShellReadyMs',
      'spawnToGpuContextReadyMs',
      'spawnToFirstFrameFenceMs',
      'spawnToAppReadyMs',
      'webShellReadyMs',
      'webFirstFrameFenceMs',
      'webAppReadyMs',
    ] as const;

    for (const field of requiredFields) {
      for (const badVal of [null, undefined, Number.NaN, 0, -5] as const) {
        expect(
          () => r5.validateDesktopHostMilestones(buildValidDesktopHostMilestones({ [field]: badVal }), `Bad ${field}`),
          `expected ${field}=${String(badVal)} to be rejected`,
        ).toThrow(new RegExp(`hostMilestones\\.${field}`));
      }
    }

    expect(() =>
      r5.validateDesktopHostMilestones(buildValidDesktopHostMilestones({ bootFailed: true }), 'BootFailed'),
    ).toThrow(/bootFailed=true/);

    expect(() =>
      r5.validateDesktopHostMilestones(
        buildValidDesktopHostMilestones({ spawnToFirstFrameFenceMs: 950, spawnToAppReadyMs: 900 }),
        'Inverted Host AppReady',
      ),
    ).toThrow(/spawnToAppReadyMs .* < spawnToFirstFrameFenceMs/);

    expect(() =>
      r5.validateDesktopHostMilestones(
        buildValidDesktopHostMilestones({ spawnToShellReadyMs: 500, spawnToFirstFrameFenceMs: 450 }),
        'Inverted Host Shell',
      ),
    ).toThrow(/spawnToFirstFrameFenceMs .* < spawnToShellReadyMs/);

    expect(() =>
      r5.validateDesktopHostMilestones(
        buildValidDesktopHostMilestones({ spawnToGpuContextReadyMs: 980, spawnToFirstFrameFenceMs: 920 }),
        'Inverted Host GPU',
      ),
    ).toThrow(/spawnToFirstFrameFenceMs .* < spawnToGpuContextReadyMs/);

    expect(() =>
      r5.validateDesktopHostMilestones(
        buildValidDesktopHostMilestones({ webFirstFrameFenceMs: 880, webAppReadyMs: 840 }),
        'Inverted Web AppReady',
      ),
    ).toThrow(/webAppReadyMs .* < webFirstFrameFenceMs/);

    expect(() =>
      r5.validateDesktopHostMilestones(
        buildValidDesktopHostMilestones({ webShellReadyMs: 900, webFirstFrameFenceMs: 850 }),
        'Inverted Web Shell',
      ),
    ).toThrow(/webFirstFrameFenceMs .* < webShellReadyMs/);

    expect(() =>
      r5.validateDesktopHostMilestones(
        buildValidDesktopHostMilestones({ spawnToWindowRevealedMs: 421, deferredNoHwGpu: false }),
        'Early Host Reveal',
      ),
    ).toThrow(/spawnToWindowRevealedMs .* < spawnToFirstFrameFenceMs/);

    const swGpuReveal = r5.validateDesktopHostMilestones(
      buildValidDesktopHostMilestones({ spawnToWindowRevealedMs: 260, deferredNoHwGpu: true }),
      'SW GPU Reveal',
    );
    expect(swGpuReveal.spawnToWindowRevealedMs).toBe(260);
  });

  it('never injects SwiftShader flags on win32 when forceSoftwareGl is false and injects them when true', async () => {
    const r5 = await importToolModule<R5DesktopModule>('../../../tools/verify-r5-desktop.mjs');

    const hwArgs = r5.buildWindowsSmokeWebView2Args({ forceSoftwareGl: false });
    expect(hwArgs).not.toContain('--use-angle=swiftshader');
    expect(hwArgs).not.toContain('--enable-unsafe-swiftshader');
    expect(hwArgs).not.toContain('--disable-gpu-sandbox');
    expect(hwArgs).toContain('--no-first-run');

    const swArgs = r5.buildWindowsSmokeWebView2Args({ forceSoftwareGl: true });
    expect(swArgs).toContain('--use-angle=swiftshader');
    expect(swArgs).toContain('--enable-unsafe-swiftshader');
    expect(swArgs).toContain('--disable-gpu-sandbox');

    const winHwLaunch = r5.buildDesktopLaunchEnv({
      platform: 'win32',
      mode: 'e2e',
      reportPath: 'C:\\tmp\\report.json',
      tempDir: 'C:\\tmp\\fs01',
      useXvfb: false,
      forceSoftwareGl: false,
    });
    expect(winHwLaunch.baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).not.toContain('swiftshader');
    expect(winHwLaunch.baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).not.toContain('--disable-gpu-sandbox');
    expect(winHwLaunch.baseEnv.LIBGL_ALWAYS_SOFTWARE).toBeUndefined();
    expect(winHwLaunch.stripEnvKeys).toContain('LIBGL_ALWAYS_SOFTWARE');

    const winSwLaunch = r5.buildDesktopLaunchEnv({
      platform: 'win32',
      mode: 'e2e',
      reportPath: 'C:\\tmp\\report.json',
      tempDir: 'C:\\tmp\\fs01',
      useXvfb: false,
      forceSoftwareGl: true,
    });
    expect(winSwLaunch.baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).toContain('--use-angle=swiftshader');
    expect(winSwLaunch.baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).toContain('--enable-unsafe-swiftshader');

    expect(r5.resolveWindowsSmokeSoftwareGl({ forceSoftwareGpu: false, hwGpu: false, requireHwGpu: false }, {})).toBe(false);
    expect(r5.resolveWindowsSmokeSoftwareGl({ forceSoftwareGpu: true, hwGpu: false, requireHwGpu: false }, {})).toBe(true);
    expect(r5.resolveWindowsSmokeSoftwareGl({ forceSoftwareGpu: false, hwGpu: false, requireHwGpu: false }, { CI: 'true' })).toBe(true);
    expect(r5.resolveWindowsSmokeSoftwareGl({ forceSoftwareGpu: false, hwGpu: true, requireHwGpu: false }, { CI: 'true' })).toBe(false);
    expect(r5.resolveWindowsSmokeSoftwareGl({ forceSoftwareGpu: false, hwGpu: false, requireHwGpu: true }, { GITHUB_ACTIONS: 'true' })).toBe(false);

    expect(
      r5.detectSoftwareGpuRun(
        { hostMilestones: { gpuAdapterInfo: 'NVIDIA GeForce RTX 5070 Ti', deferredNoHwGpu: false } },
        { useXvfb: false, forceSoftwareGl: false },
      ).softwareGpu,
    ).toBe(false);
    expect(
      r5.detectSoftwareGpuRun(
        { hostMilestones: { gpuAdapterInfo: 'Google SwiftShader', deferredNoHwGpu: false } },
        { useXvfb: false, forceSoftwareGl: false },
      ).softwareGpu,
    ).toBe(true);
    expect(
      r5.detectSoftwareGpuRun(
        { hostMilestones: { gpuAdapterInfo: 'NVIDIA GeForce RTX 5070 Ti', deferredNoHwGpu: false } },
        { useXvfb: false, forceSoftwareGl: true },
      ).softwareGpu,
    ).toBe(true);
  });
});

describe('Class 3A: tools/verify-r4-workbench.mjs cold and warm causal milestone assertions (M4)', () => {
  it('rejects appReadyMs < firstFrameFenceMs and accepts valid causal ordering on cold boot and warm reload', async () => {
    const r4 = await importToolModule<R4WorkbenchModule>('../../../tools/verify-r4-workbench.mjs');

    expect(r4.WARM_RELOAD_HW_GPU_APP_BUDGET_MS).toBe(2000);

    const validState = { appReady: true, presenting: true, drawCalls: 19 };

    const validCold = r4.evaluateColdBootGate({
      shellReadySamples: [180, 170, 165, 160, 155],
      expectedRounds: 5,
      shellReadyMs: 155,
      firstFrameFenceMs: 820,
      appReadyMs: 836,
      appReadyState: validState,
    });
    expect(validCold.ok).toBe(true);
    expect(validCold.causalOrderOk).toBe(true);
    expect(validCold.fenceToAppReadyMs).toBe(16);

    const invertedCold = r4.evaluateColdBootGate({
      shellReadySamples: [180, 170, 165, 160, 155],
      expectedRounds: 5,
      shellReadyMs: 155,
      firstFrameFenceMs: 860,
      appReadyMs: 810,
      appReadyState: validState,
    });
    expect(invertedCold.ok).toBe(false);
    expect(invertedCold.causalOrderOk).toBe(false);
    expect(invertedCold.errors.some((e) => e.includes('appReadyMs (810) < firstFrameFenceMs (860)'))).toBe(true);

    const validWarm = r4.evaluateWarmReloadGate({
      shellReadyMs: 120,
      firstFrameFenceMs: 610,
      appReadyMs: 625,
      appReadyState: validState,
      shellBudgetMs: 1500,
      appBudgetMs: r4.WARM_RELOAD_HW_GPU_APP_BUDGET_MS,
    });
    expect(validWarm.ok).toBe(true);
    expect(validWarm.causalOrderOk).toBe(true);
    expect(validWarm.fenceToAppReadyMs).toBe(15);

    const invertedWarm = r4.evaluateWarmReloadGate({
      shellReadyMs: 120,
      firstFrameFenceMs: 650,
      appReadyMs: 620,
      appReadyState: validState,
      shellBudgetMs: 1500,
      appBudgetMs: r4.WARM_RELOAD_HW_GPU_APP_BUDGET_MS,
    });
    expect(invertedWarm.ok).toBe(false);
    expect(invertedWarm.causalOrderOk).toBe(false);
    expect(invertedWarm.errors.some((e) => e.includes('appReadyMs (620) < firstFrameFenceMs (650)'))).toBe(true);

    const fenceBeforeShell = r4.validateWorkbenchBootMilestones({
      shellReadyMs: 300,
      firstFrameFenceMs: 250,
      appReadyMs: 320,
      appReadyState: validState,
    });
    expect(fenceBeforeShell.ok).toBe(false);
    expect(fenceBeforeShell.errors.some((e) => e.includes('firstFrameFenceMs (250) < shellReadyMs (300)'))).toBe(true);

    const missingFence = r4.validateWorkbenchBootMilestones({
      shellReadyMs: 120,
      firstFrameFenceMs: null,
      appReadyMs: 620,
      appReadyState: validState,
    });
    expect(missingFence.ok).toBe(false);

    const zeroDraws = r4.validateWorkbenchBootMilestones({
      shellReadyMs: 120,
      firstFrameFenceMs: 610,
      appReadyMs: 625,
      appReadyState: { appReady: true, presenting: true, drawCalls: 0 },
    });
    expect(zeroDraws.ok).toBe(false);

    const overBudgetWarm = r4.evaluateWarmReloadGate({
      shellReadyMs: 120,
      firstFrameFenceMs: 1980,
      appReadyMs: 2050,
      appReadyState: validState,
      shellBudgetMs: 1500,
      appBudgetMs: r4.WARM_RELOAD_HW_GPU_APP_BUDGET_MS,
    });
    expect(overBudgetWarm.ok).toBe(false);

    const gapExceeded = r4.validateWorkbenchBootMilestones({
      shellReadyMs: 120,
      firstFrameFenceMs: 600,
      appReadyMs: 750,
      appReadyState: validState,
      maxFenceToAppReadyGapMs: 80,
    });
    expect(gapExceeded.ok).toBe(false);
  });
});
