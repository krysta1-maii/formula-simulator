import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultPhysicsInputV1 } from '@fs01/protocol';
import { exportEngineeringPoster, type PosterPalette } from '../src/domain/export/poster';
import { APP_VERSION } from '../src/domain/persistence/defaults';
import type { FileSink } from '../src/domain/ports/file-sink';

interface MockCanvasState {
  width: number;
  height: number;
  fillTextCalls: Array<{ text: string; x: number; y: number; maxWidth?: number }>;
  clipCalls: number;
  colorStops: Array<{ offset: number; color: string }>;
  fillStyles: Array<string | object>;
  strokeStyles: string[];
}

function installMockCanvas(
  options: { failToBlob?: boolean; failDrawImage?: boolean } = {},
): MockCanvasState[] {
  const created: MockCanvasState[] = [];
  const mockDoc = {
    createElement(tag: string) {
      if (tag !== 'canvas') throw new Error(`Unexpected tag: ${tag}`);
      const state: MockCanvasState = {
        width: 0,
        height: 0,
        fillTextCalls: [],
        clipCalls: 0,
        colorStops: [],
        fillStyles: [],
        strokeStyles: [],
      };
      created.push(state);
      const grad = {
        addColorStop(offset: number, color: string) {
          state.colorStops.push({ offset, color });
        },
      };
      let currentFillStyle: string | object = '';
      let currentStrokeStyle = '';
      const ctx = {
        get fillStyle() {
          return currentFillStyle;
        },
        set fillStyle(value: string | object) {
          currentFillStyle = value;
          state.fillStyles.push(value);
        },
        get strokeStyle() {
          return currentStrokeStyle;
        },
        set strokeStyle(value: string) {
          currentStrokeStyle = value;
          state.strokeStyles.push(value);
        },
        lineWidth: 1,
        font: '',
        textBaseline: 'alphabetic',
        createLinearGradient: () => grad,
        createRadialGradient: () => grad,
        fillRect() {},
        drawImage() {
          if (options.failDrawImage) throw new Error('Simulated drawImage failure');
        },
        beginPath() {},
        moveTo() {},
        arcTo() {},
        closePath() {},
        fill() {},
        stroke() {},
        save() {},
        restore() {},
        clip() {
          state.clipCalls += 1;
        },
        fillText(text: string, x: number, y: number, maxWidth?: number) {
          state.fillTextCalls.push({
            text,
            x,
            y,
            ...(maxWidth !== undefined ? { maxWidth } : {}),
          });
        },
      };
      return {
        get width() {
          return state.width;
        },
        set width(v: number) {
          state.width = v;
        },
        get height() {
          return state.height;
        },
        set height(v: number) {
          state.height = v;
        },
        getContext(kind: string) {
          return kind === '2d' ? ctx : null;
        },
        toBlob(cb: (blob: Blob | null) => void, mimeType?: string) {
          if (options.failToBlob) {
            cb(null);
            return;
          }
          cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType ?? 'image/png' }));
        },
      };
    },
  };
  vi.stubGlobal('document', mockDoc);
  return created;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Engineering poster export (v0.11.0 PhysicsInputV1)', () => {
  const defaultPalette: PosterPalette = {
    backdropTop: '#070c12',
    backdropMid: '#0b121c',
    backdropBottom: '#070c12',
    vignetteInner: 'rgba(0,0,0,0)',
    vignetteOuter: 'rgba(0,0,0,0.45)',
    titleText: '#eef4fb',
    accent: '#45d9c8',
    subtitleText: '#8ea1b8',
    cardBg: 'rgba(10,16,24,0.86)',
    cardBorder: '#243447',
    bodyText: '#d6e2f0',
    loadsText: '#ffbe5c',
    footerText: '#8ea1b8',
  };

  const baseTelemetry = {
    simTime: 1.25,
    speedKph: 250,
    rideHeightFrontMm: 27.4,
    rideHeightRearMm: 41.2,
    downforceN: 9806.65,
    dragN: 1961.33,
    normalLoads: [3922.66, 3922.66, 4903.325, 4903.325] as const,
    accelLongG: -1.5,
    accelLatG: 0.4,
  };

  it('releases composite canvas in finally, formats kg units, and stamps APP_VERSION header', async () => {
    const canvases = installMockCanvas();
    const input = createDefaultPhysicsInputV1();
    input.boundary.speedKph = 250;

    const result = await exportEngineeringPoster({
      source: {} as CanvasImageSource,
      sourceWidth: 1280,
      sourceHeight: 720,
      input,
      units: 'kg',
      staticFeatures: null,
      telemetry: baseTelemetry,
      palette: defaultPalette,
      triggerDownload: false,
    });

    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(canvases).toHaveLength(1);
    expect(canvases[0]!.width).toBe(0);
    expect(canvases[0]!.height).toBe(0);
    expect(canvases[0]!.clipCalls).toBeGreaterThanOrEqual(1);
    expect(canvases[0]!.fillTextCalls.some((c) => c.text.includes(`v${APP_VERSION}`))).toBe(true);
    expect(canvases[0]!.fillTextCalls.some((c) => c.text.includes('CRUISE'))).toBe(true);
    expect(canvases[0]!.fillTextCalls.some((c) => c.text.includes('TB F/R'))).toBe(true);

    const loadsLine = canvases[0]!.fillTextCalls.find((c) => c.text.startsWith('LOADS '));
    expect(loadsLine?.text).toContain('400.0');
    expect(loadsLine?.text.endsWith(' kg')).toBe(true);
  });

  it('releases canvas on drawImage or toBlob error and routes native FileSink save', async () => {
    const drawFailCanvases = installMockCanvas({ failDrawImage: true });
    await expect(
      exportEngineeringPoster({
        source: {} as CanvasImageSource,
        sourceWidth: 800,
        sourceHeight: 600,
        input: createDefaultPhysicsInputV1(),
        staticFeatures: null,
        telemetry: baseTelemetry,
        palette: defaultPalette,
        triggerDownload: false,
      }),
    ).rejects.toThrow('Simulated drawImage failure');
    expect(drawFailCanvases[0]!.width).toBe(0);

    const blobFailCanvases = installMockCanvas({ failToBlob: true });
    await expect(
      exportEngineeringPoster({
        source: {} as CanvasImageSource,
        sourceWidth: 800,
        sourceHeight: 600,
        input: createDefaultPhysicsInputV1(),
        staticFeatures: null,
        telemetry: baseTelemetry,
        palette: defaultPalette,
        triggerDownload: false,
      }),
    ).rejects.toThrow('Failed to encode engineering poster PNG');
    expect(blobFailCanvases[0]!.height).toBe(0);

    installMockCanvas();
    const saveBinary = vi.fn(async () => ({
      saved: true,
      path: '/tmp/poster.png',
      byteLength: 4,
    }));
    const sink: FileSink = {
      hasNativeDialog: true,
      saveBinary,
    };
    const res = await exportEngineeringPoster({
      source: {} as CanvasImageSource,
      sourceWidth: 800,
      sourceHeight: 600,
      input: createDefaultPhysicsInputV1(),
      staticFeatures: null,
      telemetry: baseTelemetry,
      palette: defaultPalette,
      fileSink: sink,
      triggerDownload: true,
    });
    expect(res.saved).toBe(true);
    expect(saveBinary).toHaveBeenCalledWith('png', expect.any(Uint8Array), res.fileName);
  });
});
