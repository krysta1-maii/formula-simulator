import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../..');

type RectLike = {
  readonly left: number;
  readonly top: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly width?: number;
  readonly height?: number;
};

type HitProbe = {
  readonly label: string;
  readonly mode: string;
  readonly expectContainer?: string | null;
  readonly point: { readonly x: number; readonly y: number } | null;
  readonly targetRect?: RectLike | null;
  readonly hit: {
    readonly tagName: string | null;
    readonly id?: string;
    readonly className?: string;
    readonly hitsTarget: boolean;
    readonly insideFallback: boolean;
    readonly insideBootError: boolean;
    readonly insideSuspendedOverlay: boolean;
    readonly insideUnderlay: boolean;
    readonly insideViewport: boolean;
  } | null;
};

type UiHarnessModule = {
  readonly rectsIntersect: (
    rectA: RectLike,
    rectB: RectLike,
    tolerancePx?: number,
  ) => {
    readonly intersects: boolean;
    readonly overlapWidth: number;
    readonly overlapHeight: number;
    readonly overlapArea: number;
  };
  readonly validateNonOverlappingOverlayRects: (input: {
    readonly bootErrorRect: RectLike | null;
    readonly suspendedCardRect: RectLike | null;
    readonly viewportLabel?: string;
    readonly tolerancePx?: number;
  }) => {
    readonly ok: boolean;
    readonly intersects: boolean;
    readonly overlapWidth: number;
    readonly overlapHeight: number;
    readonly overlapArea: number;
    readonly errors: readonly string[];
  };
  readonly validateUnderlayStackingIsolation: (input: {
    readonly underlay: {
      readonly position: string;
      readonly zIndex: number | null;
      readonly isolation?: string;
    } | null;
    readonly overlays: {
      readonly stageFallbackZ: number | null;
      readonly suspendedOverlayZ: number | null;
      readonly bootErrorZ: number | null;
      readonly stageFallbackOutsideUnderlay?: boolean;
      readonly suspendedOutsideUnderlay?: boolean;
      readonly bootErrorOutsideUnderlay?: boolean;
      readonly underlayHasFallbackOrError?: boolean;
    };
    readonly underlayChildren?: {
      readonly pickHudInsideUnderlay?: boolean;
      readonly camBarInsideUnderlay?: boolean;
      readonly tlControlsInsideUnderlay?: boolean;
    } | null;
  }) => {
    readonly ok: boolean;
    readonly createsStackingContext: boolean;
    readonly effectiveUnderlayZ: number | null;
    readonly errors: readonly string[];
  };
  readonly validateOverlayHitTargets: (probes: readonly HitProbe[]) => {
    readonly ok: boolean;
    readonly checkedCount: number;
    readonly errors: readonly string[];
  };
  readonly validateStageOverlayHardening: (input: {
    readonly at1440: Record<string, unknown>;
    readonly at1280: Record<string, unknown>;
  }) => {
    readonly ok: boolean;
    readonly errors: readonly string[];
  };
};

type PixelVarianceStats = {
  readonly sampleCount: number;
  readonly crop: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly lumaMean: number;
  readonly lumaStdDev: number;
  readonly lumaMin: number;
  readonly lumaMax: number;
  readonly lumaRange: number;
  readonly maxChannelStdDev: number;
  readonly maxChannelRange: number;
  readonly nonMeanRatio: number;
};

type CaptureDocsModule = {
  readonly CAPTURE_TARGETS: readonly string[];
  readonly decodePngRgba: (rawBytes: Uint8Array | Buffer) => {
    readonly width: number;
    readonly height: number;
    readonly colorType: number;
    readonly bitDepth: number;
    readonly rgba: Uint8Array;
  };
  readonly resolveViewportCropForScreenshot: (input: {
    readonly viewportRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
    readonly cssWidth: number;
    readonly cssHeight: number;
    readonly imageWidth: number;
    readonly imageHeight: number;
  }) => { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly computePixelVariance: (
    rgba: Uint8Array,
    width: number,
    height: number,
    crop?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null,
  ) => PixelVarianceStats;
  readonly validateViewportPixelVariance: (
    rgba: Uint8Array,
    width: number,
    height: number,
    options?: Record<string, unknown>,
  ) => {
    readonly ok: boolean;
    readonly errors: readonly string[];
    readonly stats: PixelVarianceStats;
  };
  readonly validatePngBuffer: (
    rawBytes: Uint8Array | Buffer,
    options?: Record<string, unknown>,
  ) => {
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly variance: PixelVarianceStats;
  };
  readonly assertValidPng: (
    filePath: string,
    minBytesOrOptions?: number | Record<string, unknown>,
  ) => {
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly variance: PixelVarianceStats;
  };
  readonly createCaptureRun: (outputDirectory: string) => {
    readonly directory: string;
    readonly generated: Set<string>;
    readonly validationOptions: Map<string, Record<string, unknown>>;
  };
  readonly saveCapture: (
    run: { readonly directory: string; readonly generated: Set<string>; readonly validationOptions: Map<string, Record<string, unknown>> },
    name: string,
    data: Buffer,
    expectedTargets?: readonly string[],
    validationOptions?: Record<string, unknown>,
  ) => {
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly variance: PixelVarianceStats;
  };
  readonly validateCaptureRun: (
    run: { readonly directory: string; readonly generated: Set<string>; readonly validationOptions: Map<string, Record<string, unknown>> },
    expectedTargets?: readonly string[],
  ) => boolean;
};

async function importToolModule<T>(relPathFromTest: string): Promise<T> {
  const moduleUrl = new URL(relPathFromTest, import.meta.url).href;
  const loaded: unknown = await import(moduleUrl);
  return loaded as T;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    const entry = CRC32_TABLE[(c ^ byte) & 0xff] ?? 0;
    c = entry ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, Buffer.from(data), crcBuf]);
}

function encodeSyntheticPng(
  width: number,
  height: number,
  rgba: Uint8Array,
  options: { readonly colorType?: 0 | 2 | 4 | 6; readonly filterType?: 0 | 1 | 2 | 3 | 4; readonly paddingBytes?: number } = {},
): Buffer {
  const colorType = options.colorType ?? 6;
  const filterType = options.filterType ?? 0;
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * bpp;
  const scanlines = Buffer.alloc(height * (stride + 1));
  const packed = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const srcIdx = (y * width + x) * 4;
      const dstIdx = y * stride + x * bpp;
      if (bpp >= 3) {
        packed[dstIdx] = rgba[srcIdx] ?? 0;
        packed[dstIdx + 1] = rgba[srcIdx + 1] ?? 0;
        packed[dstIdx + 2] = rgba[srcIdx + 2] ?? 0;
        if (bpp === 4) {
          packed[dstIdx + 3] = rgba[srcIdx + 3] ?? 255;
        }
      } else {
        packed[dstIdx] = rgba[srcIdx] ?? 0;
        if (bpp === 2) {
          packed[dstIdx + 1] = rgba[srcIdx + 3] ?? 255;
        }
      }
    }
  }
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };
  for (let y = 0; y < height; y += 1) {
    const outRow = y * (stride + 1);
    scanlines[outRow] = filterType;
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const cur = packed[rowStart + x] ?? 0;
      const left = x >= bpp ? (packed[rowStart + x - bpp] ?? 0) : 0;
      const up = y > 0 ? (packed[rowStart - stride + x] ?? 0) : 0;
      const upLeft = x >= bpp && y > 0 ? (packed[rowStart - stride + x - bpp] ?? 0) : 0;
      if (filterType === 1) {
        scanlines[outRow + 1 + x] = (cur - left) & 255;
      } else if (filterType === 2) {
        scanlines[outRow + 1 + x] = (cur - up) & 255;
      } else if (filterType === 3) {
        scanlines[outRow + 1 + x] = (cur - ((left + up) >> 1)) & 255;
      } else if (filterType === 4) {
        scanlines[outRow + 1 + x] = (cur - paeth(left, up, upLeft)) & 255;
      } else {
        scanlines[outRow + 1 + x] = cur;
      }
    }
  }

  const chunks: Buffer[] = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
  ];
  if (options.paddingBytes && options.paddingBytes > 0) {
    const pad = Buffer.alloc(options.paddingBytes, 0x41);
    chunks.push(makePngChunk('tEXt', pad));
  }
  chunks.push(makePngChunk('IDAT', deflateSync(scanlines)));
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeUniformRgba(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  }
  return rgba;
}

function paintTexturedRegion(
  rgba: Uint8Array,
  imgWidth: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): void {
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      const idx = (y * imgWidth + x) * 4;
      const hash = ((x * 73856093) ^ (y * 19349663)) >>> 0;
      const inCarBody = x > x0 + w * 0.25 && x < x0 + w * 0.75 && y > y0 + h * 0.3 && y < y0 + h * 0.72;
      if (inCarBody) {
        rgba[idx] = 170 + (hash % 75);
        rgba[idx + 1] = 85 + ((hash >>> 8) % 90);
        rgba[idx + 2] = 35 + ((hash >>> 16) % 60);
      } else {
        rgba[idx] = 18 + (hash % 36);
        rgba[idx + 1] = 20 + ((hash >>> 8) % 36);
        rgba[idx + 2] = 24 + ((hash >>> 16) % 42);
      }
      rgba[idx + 3] = 255;
    }
  }
}

function buildValidStageOverlayFixture() {
  const makeHit = (overrides: Partial<NonNullable<HitProbe['hit']>>): NonNullable<HitProbe['hit']> => ({
    tagName: 'DIV',
    id: '',
    className: '',
    hitsTarget: false,
    insideFallback: false,
    insideBootError: false,
    insideSuspendedOverlay: false,
    insideUnderlay: false,
    insideViewport: false,
    ...overrides,
  });

  const at1440 = {
    readyState: {
      underlayStacking: { position: 'relative', zIndex: 0, isolation: 'auto' },
      underlayHasFallbackOrError: false,
      pickHudInsideUnderlay: true,
      camBarInsideUnderlay: true,
      tlControlsInsideUnderlay: true,
      hitTargets: [
        {
          label: 'ready-1440-viewport',
          mode: 'viewport-unoccluded',
          point: { x: 420, y: 260 },
          targetRect: { left: 0, top: 44, right: 840, bottom: 480, width: 840, height: 436 },
          hit: makeHit({ tagName: 'CANVAS', insideUnderlay: true, insideViewport: true, hitsTarget: true }),
        },
        {
          label: 'ready-1440-summary-btn',
          mode: 'target-clickable',
          expectContainer: 'underlay',
          point: { x: 54, y: 67 },
          targetRect: { left: 10, top: 54, right: 98, bottom: 80, width: 88, height: 26 },
          hit: makeHit({ tagName: 'BUTTON', id: 'btnSummaryPop', insideUnderlay: true, hitsTarget: true }),
        },
      ],
    },
    preparingState: {
      fallbackOutsideUnderlay: true,
      hitTargets: [
        {
          label: 'preparing-1440-viewport-occluded',
          mode: 'fallback-occludes',
          point: { x: 420, y: 260 },
          targetRect: { left: 0, top: 44, right: 840, bottom: 480, width: 840, height: 436 },
          hit: makeHit({ tagName: 'DIV', className: 'rig-stage-fallback', insideFallback: true }),
        },
        {
          label: 'preparing-1440-pick-hud-occluded',
          mode: 'fallback-occludes',
          point: { x: 780, y: 66 },
          targetRect: { left: 720, top: 54, right: 830, bottom: 78, width: 110, height: 24 },
          hit: makeHit({ tagName: 'DIV', className: 'rig-stage-fallback', insideFallback: true }),
        },
      ],
    },
    failedState: {
      bootErrOutsideUnderlay: true,
      hitTargets: [
        {
          label: 'failed-1440-retry-btn-clickable',
          mode: 'target-clickable',
          expectContainer: 'boot-error',
          point: { x: 760, y: 102 },
          targetRect: { left: 720, top: 91, right: 800, bottom: 113, width: 80, height: 22 },
          hit: makeHit({ tagName: 'BUTTON', id: 'btnRetryPresentation', insideBootError: true, hitsTarget: true }),
        },
        {
          label: 'failed-1440-viewport-occluded',
          mode: 'fallback-occludes',
          point: { x: 420, y: 260 },
          targetRect: { left: 0, top: 44, right: 840, bottom: 480, width: 840, height: 436 },
          hit: makeHit({ tagName: 'DIV', className: 'rig-stage-fallback is-error', insideFallback: true }),
        },
      ],
    },
    failedAndSuspendedState: {
      suspendedOutsideUnderlay: true,
      bootErrorRect: { left: 10, top: 44, right: 830, bottom: 80, width: 820, height: 36 },
      suspendedCardRect: { left: 210, top: 108, right: 630, bottom: 380, width: 420, height: 272 },
      hitTargets: [
        {
          label: 'failed-suspended-1440-retry-btn-clickable',
          mode: 'target-clickable',
          expectContainer: 'boot-error',
          point: { x: 760, y: 62 },
          targetRect: { left: 720, top: 51, right: 800, bottom: 73, width: 80, height: 22 },
          hit: makeHit({ tagName: 'BUTTON', id: 'btnRetryPresentation', insideBootError: true, hitsTarget: true }),
        },
        {
          label: 'failed-suspended-1440-jump-btn-clickable',
          mode: 'target-clickable',
          expectContainer: 'suspended-overlay',
          point: { x: 300, y: 280 },
          targetRect: { left: 240, top: 268, right: 360, bottom: 292, width: 120, height: 24 },
          hit: makeHit({ tagName: 'BUTTON', className: 'suspended-jump-btn', insideSuspendedOverlay: true, hitsTarget: true }),
        },
        {
          label: 'failed-suspended-1440-cam-btn-occluded',
          mode: 'overlay-occludes-underlay',
          point: { x: 760, y: 460 },
          targetRect: { left: 730, top: 448, right: 790, bottom: 472, width: 60, height: 24 },
          hit: makeHit({ tagName: 'DIV', id: 'rigSuspendedOverlay', insideSuspendedOverlay: true }),
        },
      ],
    },
    zHierarchy: {
      underlay: 0,
      stageFallback: 25,
      suspendedOverlay: 26,
      bootError: 30,
    },
  };

  const at1280 = {
    failedAndSuspendedState1280: {
      bootErrorRect: { left: 10, top: 10, right: 680, bottom: 46, width: 670, height: 36 },
      suspendedCardRect: { left: 135, top: 58, right: 555, bottom: 310, width: 420, height: 252 },
      hitTargets: [
        {
          label: 'failed-suspended-1280-retry-btn-clickable',
          mode: 'target-clickable',
          expectContainer: 'boot-error',
          point: { x: 630, y: 28 },
          targetRect: { left: 590, top: 17, right: 670, bottom: 39, width: 80, height: 22 },
          hit: makeHit({ tagName: 'BUTTON', id: 'btnRetryPresentation', insideBootError: true, hitsTarget: true }),
        },
        {
          label: 'failed-suspended-1280-jump-btn-clickable',
          mode: 'target-clickable',
          expectContainer: 'suspended-overlay',
          point: { x: 240, y: 230 },
          targetRect: { left: 180, top: 218, right: 300, bottom: 242, width: 120, height: 24 },
          hit: makeHit({ tagName: 'BUTTON', className: 'suspended-jump-btn', insideSuspendedOverlay: true, hitsTarget: true }),
        },
        {
          label: 'failed-suspended-1280-cam-btn-occluded',
          mode: 'overlay-occludes-underlay',
          point: { x: 620, y: 360 },
          targetRect: { left: 590, top: 348, right: 650, bottom: 372, width: 60, height: 24 },
          hit: makeHit({ tagName: 'DIV', id: 'rigSuspendedOverlay', insideSuspendedOverlay: true }),
        },
      ],
    },
  };

  return { at1440, at1280 };
}

describe('Class 3B UI harness overlay/stacking/occlusion gates (verify-ui-harness.mjs)', () => {
  it('validates #rigStageUnderlay stacking isolation and rejects broken or inverted stacking contexts', async () => {
    const uiHarness = await importToolModule<UiHarnessModule>('../../../tools/verify-ui-harness.mjs');

    const valid = uiHarness.validateUnderlayStackingIsolation({
      underlay: { position: 'relative', zIndex: 0, isolation: 'auto' },
      overlays: {
        stageFallbackZ: 25,
        suspendedOverlayZ: 26,
        bootErrorZ: 30,
        stageFallbackOutsideUnderlay: true,
        suspendedOutsideUnderlay: true,
        bootErrorOutsideUnderlay: true,
        underlayHasFallbackOrError: false,
      },
      underlayChildren: {
        pickHudInsideUnderlay: true,
        camBarInsideUnderlay: true,
        tlControlsInsideUnderlay: true,
      },
    });
    expect(valid.ok).toBe(true);
    expect(valid.createsStackingContext).toBe(true);
    expect(valid.effectiveUnderlayZ).toBe(0);

    const isolatedViaCss = uiHarness.validateUnderlayStackingIsolation({
      underlay: { position: 'static', zIndex: null, isolation: 'isolate' },
      overlays: { stageFallbackZ: 25, suspendedOverlayZ: 26, bootErrorZ: 30 },
    });
    expect(isolatedViaCss.ok).toBe(true);
    expect(isolatedViaCss.effectiveUnderlayZ).toBe(0);

    const noIsolation = uiHarness.validateUnderlayStackingIsolation({
      underlay: { position: 'relative', zIndex: null, isolation: 'auto' },
      overlays: { stageFallbackZ: 25, suspendedOverlayZ: 26, bootErrorZ: 30 },
    });
    expect(noIsolation.ok).toBe(false);
    expect(noIsolation.errors.some((e) => e.includes('isolated stacking context'))).toBe(true);

    const elevatedUnderlay = uiHarness.validateUnderlayStackingIsolation({
      underlay: { position: 'relative', zIndex: 40, isolation: 'auto' },
      overlays: { stageFallbackZ: 25, suspendedOverlayZ: 26, bootErrorZ: 30 },
    });
    expect(elevatedUnderlay.ok).toBe(false);
    expect(elevatedUnderlay.errors.some((e) => e.includes('strictly below .rig-stage-fallback'))).toBe(true);

    const invertedOverlays = uiHarness.validateUnderlayStackingIsolation({
      underlay: { position: 'relative', zIndex: 0, isolation: 'auto' },
      overlays: {
        stageFallbackZ: 27,
        suspendedOverlayZ: 26,
        bootErrorZ: 30,
        bootErrorOutsideUnderlay: false,
      },
      underlayChildren: {
        pickHudInsideUnderlay: false,
        camBarInsideUnderlay: true,
      },
    });
    expect(invertedOverlays.ok).toBe(false);
    expect(invertedOverlays.errors.some((e) => e.includes('#rigSuspendedOverlay'))).toBe(true);
    expect(invertedOverlays.errors.some((e) => e.includes('outside #rigStageUnderlay'))).toBe(true);
    expect(invertedOverlays.errors.some((e) => e.includes('#rigPickHud'))).toBe(true);
  });

  it('verifies elementFromPoint real occlusion and interactive clickability, rejecting occluded or pass-through targets', async () => {
    const uiHarness = await importToolModule<UiHarnessModule>('../../../tools/verify-ui-harness.mjs');

    const { at1440 } = buildValidStageOverlayFixture();
    const validProbes = [
      ...at1440.readyState.hitTargets,
      ...at1440.preparingState.hitTargets,
      ...at1440.failedState.hitTargets,
      ...at1440.failedAndSuspendedState.hitTargets,
    ];
    const passRes = uiHarness.validateOverlayHitTargets(validProbes);
    expect(passRes.ok).toBe(true);
    expect(passRes.checkedCount).toBe(validProbes.length);

    const passThroughFallback = uiHarness.validateOverlayHitTargets([
      {
        label: 'preparing-pick-hud-leaked',
        mode: 'fallback-occludes',
        point: { x: 780, y: 66 },
        targetRect: { left: 720, top: 54, right: 830, bottom: 78, width: 110, height: 24 },
        hit: {
          tagName: 'DIV',
          id: 'rigPickHud',
          className: 'rig-pick-hud',
          hitsTarget: true,
          insideFallback: false,
          insideBootError: false,
          insideSuspendedOverlay: false,
          insideUnderlay: true,
          insideViewport: false,
        },
      },
    ]);
    expect(passThroughFallback.ok).toBe(false);
    expect(passThroughFallback.errors[0]).toContain('.rig-stage-fallback to intercept');

    const occludedJumpButton = uiHarness.validateOverlayHitTargets([
      {
        label: 'failed-suspended-1280-jump-occluded-by-boot-error',
        mode: 'target-clickable',
        expectContainer: 'suspended-overlay',
        point: { x: 240, y: 62 },
        targetRect: { left: 180, top: 50, right: 300, bottom: 74, width: 120, height: 24 },
        hit: {
          tagName: 'DIV',
          id: '',
          className: 'rig-boot-error',
          hitsTarget: false,
          insideFallback: false,
          insideBootError: true,
          insideSuspendedOverlay: false,
          insideUnderlay: false,
          insideViewport: false,
        },
      },
    ]);
    expect(occludedJumpButton.ok).toBe(false);
    expect(occludedJumpButton.errors[0]).toContain('interactive target to be clickable');

    const occludedReadyViewport = uiHarness.validateOverlayHitTargets([
      {
        label: 'ready-viewport-covered-by-lingering-fallback',
        mode: 'viewport-unoccluded',
        point: { x: 420, y: 260 },
        targetRect: { left: 0, top: 44, right: 840, bottom: 480, width: 840, height: 436 },
        hit: {
          tagName: 'DIV',
          className: 'rig-stage-fallback',
          hitsTarget: false,
          insideFallback: true,
          insideBootError: false,
          insideSuspendedOverlay: false,
          insideUnderlay: false,
          insideViewport: false,
        },
      },
    ]);
    expect(occludedReadyViewport.ok).toBe(false);
    expect(occludedReadyViewport.errors[0]).toContain('unoccluded #viewport');

    expect(uiHarness.validateOverlayHitTargets([]).ok).toBe(false);
  });

  it('rejects overlapping .rig-boot-error and .suspended-overlay-card bounding rects (1280x800 regression) while accepting separated layouts', async () => {
    const uiHarness = await importToolModule<UiHarnessModule>('../../../tools/verify-ui-harness.mjs');

    const separated = uiHarness.validateNonOverlappingOverlayRects({
      bootErrorRect: { left: 10, top: 10, right: 650, bottom: 46, width: 640, height: 36 },
      suspendedCardRect: { left: 120, top: 58, right: 540, bottom: 320, width: 420, height: 262 },
      viewportLabel: '1280x800',
    });
    expect(separated.ok).toBe(true);
    expect(separated.intersects).toBe(false);
    expect(separated.overlapArea).toBe(0);

    const edgeTouching = uiHarness.validateNonOverlappingOverlayRects({
      bootErrorRect: { left: 10, top: 44, right: 650, bottom: 80, width: 640, height: 36 },
      suspendedCardRect: { left: 120, top: 80, right: 540, bottom: 320, width: 420, height: 240 },
      viewportLabel: '1280x800',
    });
    expect(edgeTouching.ok).toBe(true);
    expect(edgeTouching.intersects).toBe(false);

    const overlap1280 = uiHarness.validateNonOverlappingOverlayRects({
      bootErrorRect: { left: 10, top: 44, right: 650, bottom: 82, width: 640, height: 38 },
      suspendedCardRect: { left: 120, top: 56, right: 540, bottom: 320, width: 420, height: 264 },
      viewportLabel: '1280x800',
    });
    expect(overlap1280.ok).toBe(false);
    expect(overlap1280.intersects).toBe(true);
    expect(overlap1280.overlapWidth).toBe(420);
    expect(overlap1280.overlapHeight).toBe(26);
    expect(overlap1280.errors[0]).toContain('[1280x800]');
    expect(overlap1280.errors[0]).toContain('overlaps .suspended-overlay-card');

    const missingRect = uiHarness.validateNonOverlappingOverlayRects({
      bootErrorRect: null,
      suspendedCardRect: { left: 120, top: 56, right: 540, bottom: 320, width: 420, height: 264 },
      viewportLabel: '1280x800',
    });
    expect(missingRect.ok).toBe(false);

    const fixture = buildValidStageOverlayFixture();
    expect(uiHarness.validateStageOverlayHardening(fixture).ok).toBe(true);

    const broken1280Fixture = buildValidStageOverlayFixture();
    broken1280Fixture.at1280.failedAndSuspendedState1280.bootErrorRect = {
      left: 10,
      top: 44,
      right: 680,
      bottom: 82,
      width: 670,
      height: 38,
    };
    const compositeFail = uiHarness.validateStageOverlayHardening(broken1280Fixture);
    expect(compositeFail.ok).toBe(false);
    expect(compositeFail.errors.some((e) => e.includes('[1280x800]') && e.includes('overlaps'))).toBe(true);
  });
});

describe('Class 3B docs capture pixel variance gates (capture-docs-nextgen.mjs)', () => {
  it('rejects uniform #111214 blank canvas and low-contrast fallback grid while accepting genuine textured 3D viewport pixels', async () => {
    const captureMod = await importToolModule<CaptureDocsModule>('../../../tools/capture-docs-nextgen.mjs');

    const width = 320;
    const height = 240;
    const blankRgba = makeUniformRgba(width, height, 17, 18, 20, 255);
    const blankResult = captureMod.validateViewportPixelVariance(blankRgba, width, height, { label: '#viewport' });
    expect(blankResult.ok).toBe(false);
    expect(blankResult.stats.lumaStdDev).toBe(0);
    expect(blankResult.stats.lumaRange).toBe(0);
    expect(blankResult.stats.nonMeanRatio).toBe(0);
    expect(blankResult.errors.some((e) => e.includes('blank/uniform canvas'))).toBe(true);

    const faintGridRgba = makeUniformRgba(width, height, 17, 18, 20, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (x % 36 === 0 || y % 36 === 0) {
          const idx = (y * width + x) * 4;
          faintGridRgba[idx] = 23;
          faintGridRgba[idx + 1] = 24;
          faintGridRgba[idx + 2] = 27;
        }
      }
    }
    const faintGridResult = captureMod.validateViewportPixelVariance(faintGridRgba, width, height, { label: '#viewport' });
    expect(faintGridResult.ok).toBe(false);
    expect(faintGridResult.stats.lumaStdDev).toBeLessThan(4.0);

    const renderedRgba = makeUniformRgba(width, height, 17, 18, 20, 255);
    paintTexturedRegion(renderedRgba, width, 0, 0, width, height);
    const renderedResult = captureMod.validateViewportPixelVariance(renderedRgba, width, height, { label: '#viewport' });
    expect(renderedResult.ok).toBe(true);
    expect(renderedResult.stats.lumaStdDev).toBeGreaterThan(15);
    expect(renderedResult.stats.lumaRange).toBeGreaterThan(80);
  });

  it('rejects large PNGs (> 12 KiB) when #viewport is blank #111214 even if surrounding chrome inflates PNG byte size', async () => {
    const captureMod = await importToolModule<CaptureDocsModule>('../../../tools/capture-docs-nextgen.mjs');

    const imgW = 640;
    const imgH = 480;
    const viewportCrop = { x: 16, y: 40, width: 320, height: 220 };

    const chromeWithBlankViewport = makeUniformRgba(imgW, imgH, 17, 18, 20, 255);
    paintTexturedRegion(chromeWithBlankViewport, imgW, 0, 0, imgW, imgH);
    for (let y = viewportCrop.y; y < viewportCrop.y + viewportCrop.height; y += 1) {
      for (let x = viewportCrop.x; x < viewportCrop.x + viewportCrop.width; x += 1) {
        const idx = (y * imgW + x) * 4;
        chromeWithBlankViewport[idx] = 17;
        chromeWithBlankViewport[idx + 1] = 18;
        chromeWithBlankViewport[idx + 2] = 20;
        chromeWithBlankViewport[idx + 3] = 255;
      }
    }

    const largeBlankViewportPng = encodeSyntheticPng(imgW, imgH, chromeWithBlankViewport, {
      colorType: 2,
      filterType: 1,
    });
    expect(largeBlankViewportPng.length).toBeGreaterThan(12000);

    expect(() =>
      captureMod.validatePngBuffer(largeBlankViewportPng, {
        minBytes: 12000,
        viewportRegion: {
          viewportRect: { left: 16, top: 40, width: 320, height: 220 },
          cssWidth: 640,
          cssHeight: 480,
        },
        label: '#viewport',
      }),
    ).toThrow(/blank\/uniform canvas/);

    const paddedFullBlankPng = encodeSyntheticPng(320, 240, makeUniformRgba(320, 240, 17, 18, 20, 255), {
      colorType: 6,
      filterType: 2,
      paddingBytes: 16000,
    });
    expect(paddedFullBlankPng.length).toBeGreaterThan(12000);
    expect(() => captureMod.validatePngBuffer(paddedFullBlankPng, { minBytes: 12000 })).toThrow(/blank\/uniform canvas/);

    const fullRenderedRgba = makeUniformRgba(imgW, imgH, 17, 18, 20, 255);
    paintTexturedRegion(fullRenderedRgba, imgW, 0, 0, imgW, imgH);
    const validPng = encodeSyntheticPng(imgW, imgH, fullRenderedRgba, { colorType: 2, filterType: 1 });
    expect(validPng.length).toBeGreaterThan(12000);

    const validated = captureMod.validatePngBuffer(validPng, {
      minBytes: 12000,
      viewportRegion: {
        viewportRect: { left: 16, top: 40, width: 320, height: 220 },
        cssWidth: 640,
        cssHeight: 480,
      },
      label: '#viewport',
    });
    expect(validated.width).toBe(imgW);
    expect(validated.height).toBe(imgH);
    expect(validated.variance.lumaStdDev).toBeGreaterThan(15);

    const tmpRoot = mkdtempSync(join(tmpdir(), 'fs01-capture-gate-test-'));
    try {
      const run = captureMod.createCaptureRun(tmpRoot);
      const targetList = ['01-overview.png'] as const;
      expect(() =>
        captureMod.saveCapture(run, '01-overview.png', largeBlankViewportPng, targetList, {
          viewportRegion: {
            viewportRect: { left: 16, top: 40, width: 320, height: 220 },
            cssWidth: 640,
            cssHeight: 480,
          },
          label: '#viewport',
        }),
      ).toThrow(/blank\/uniform canvas/);

      const saved = captureMod.saveCapture(run, '01-overview.png', validPng, targetList, {
        viewportRegion: {
          viewportRect: { left: 16, top: 40, width: 320, height: 220 },
          cssWidth: 640,
          cssHeight: 480,
        },
        label: '#viewport',
      });
      expect(saved.variance.lumaStdDev).toBeGreaterThan(15);
      expect(captureMod.validateCaptureRun(run, targetList)).toBe(true);

      writeFileSync(join(run.directory, '01-overview.png'), largeBlankViewportPng);
      expect(() => captureMod.validateCaptureRun(run, targetList)).toThrow(/blank\/uniform canvas/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('maps CSS viewport bounds accurately across anisotropic scales and passes real docs/assets/01-overview.png', async () => {
    const captureMod = await importToolModule<CaptureDocsModule>('../../../tools/capture-docs-nextgen.mjs');

    const crop = captureMod.resolveViewportCropForScreenshot({
      viewportRect: { left: 10, top: 50, width: 700, height: 400 },
      cssWidth: 1400,
      cssHeight: 800,
      imageWidth: 2800,
      imageHeight: 1200,
    });
    expect(crop).toEqual({ x: 20, y: 75, width: 1400, height: 600 });

    expect(() =>
      captureMod.resolveViewportCropForScreenshot({
        viewportRect: { left: 0, top: 0, width: 0, height: 200 },
        cssWidth: 1440,
        cssHeight: 900,
        imageWidth: 1440,
        imageHeight: 900,
      }),
    ).toThrow(/non-positive geometry/);

    const realOverviewPath = join(REPO_ROOT, 'docs/assets/01-overview.png');
    const realInfo = captureMod.assertValidPng(realOverviewPath, {
      viewportRegion: {
        viewportRect: { left: 20, top: 60, width: 720, height: 420 },
        cssWidth: 1440,
        cssHeight: 900,
      },
      label: '#viewport',
    });
    expect(realInfo.width).toBe(1440);
    expect(realInfo.height).toBe(900);
    expect(realInfo.variance.lumaStdDev).toBeGreaterThan(15);
  });

  it('decodes all PNG filter modes (0..4) accurately, rejects corrupted PNGs, and confirms live harness wiring', async () => {
    const captureMod = await importToolModule<CaptureDocsModule>('../../../tools/capture-docs-nextgen.mjs');

    const w = 32;
    const h = 24;
    const sourceRgba = makeUniformRgba(w, h, 17, 18, 20, 255);
    paintTexturedRegion(sourceRgba, w, 0, 0, w, h);

    for (const filterType of [0, 1, 2, 3, 4] as const) {
      const encoded = encodeSyntheticPng(w, h, sourceRgba, { colorType: 6, filterType });
      const decoded = captureMod.decodePngRgba(encoded);
      expect(decoded.width).toBe(w);
      expect(decoded.height).toBe(h);
      expect(Buffer.from(decoded.rgba).equals(Buffer.from(sourceRgba))).toBe(true);
    }

    expect(() => captureMod.decodePngRgba(Buffer.from('not-a-png'))).toThrow(/bad signature/);

    const uiHarnessSource = readFileSync(join(REPO_ROOT, 'tools/verify-ui-harness.mjs'), 'utf8');
    expect(uiHarnessSource).toContain('document.elementFromPoint(');
    expect(uiHarnessSource).toContain('validateStageOverlayHardening');
    expect(uiHarnessSource).toContain('failedAndSuspendedState1280');
    expect(uiHarnessSource).toContain('suspendedCardRect');
    expect(uiHarnessSource).not.toContain('stageOverlayProbe1440.zHierarchy.stageFallback > stageOverlayProbe1440.zHierarchy.pickHud');
    expect(uiHarnessSource).not.toContain('stageOverlayProbe1440.zHierarchy.stageFallback > stageOverlayProbe1440.zHierarchy.camBar');
  });
});
