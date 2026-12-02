import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRigConfig } from '../src/persistence/defaults';
import { exportEngineeringPoster } from '../src/export/poster';

interface MockCanvasState {
  width: number;
  height: number;
  fillTextCalls: Array<{ text: string; x: number; y: number; maxWidth?: number }>;
  clipCalls: number;
}

function installMockCanvas(options: { failToBlob?: boolean; failDrawImage?: boolean } = {}): MockCanvasState[] {
  const created: MockCanvasState[] = [];
  const mockDoc = {
    createElement(tag: string) {
      if (tag !== 'canvas') throw new Error(`Unexpected tag: ${tag}`);
      const state: MockCanvasState = {
        width: 0,
        height: 0,
        fillTextCalls: [],
        clipCalls: 0,
      };
      created.push(state);
      const grad = { addColorStop() {} };
      const ctx = {
        fillStyle: '',
        strokeStyle: '',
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
          state.fillTextCalls.push({ text, x, y, ...(maxWidth !== undefined ? { maxWidth } : {}) });
        },
      };
      return {
        get width() { return state.width; },
        set width(v: number) { state.width = v; },
        get height() { return state.height; },
        set height(v: number) { state.height = v; },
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

describe('Engineering poster export (R4-F13 & P3)', () => {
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

  it('releases composite canvas backing store in finally on success and supports kg units + maxWidth/clip', async () => {
    const canvases = installMockCanvas();
    const cfg = createDefaultRigConfig();
    cfg.view.units = 'kg';

    const result = await exportEngineeringPoster({
      source: {} as CanvasImageSource,
      sourceWidth: 1280,
      sourceHeight: 720,
      config: cfg,
      staticFeatures: null,
      telemetry: baseTelemetry,
      triggerDownload: false,
    });

    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    expect(result.blob.size).toBeGreaterThan(0);

    // Composite canvas MUST be released to 0x0 after export.
    expect(canvases).toHaveLength(1);
    expect(canvases[0]!.width).toBe(0);
    expect(canvases[0]!.height).toBe(0);

    // Card clipping and maxWidth protection MUST be applied on all text lines.
    expect(canvases[0]!.clipCalls).toBeGreaterThanOrEqual(1);
    expect(canvases[0]!.fillTextCalls.every((c) => typeof c.maxWidth === 'number' && c.maxWidth > 0)).toBe(true);

    // kg unit MUST be respected for loads & aero forces.
    const loadsLine = canvases[0]!.fillTextCalls.find((c) => c.text.startsWith('LOADS '));
    expect(loadsLine?.text).toContain('400.0');
    expect(loadsLine?.text).toContain('500.0');
    expect(loadsLine?.text.endsWith(' kg')).toBe(true);
    const aeroLine = canvases[0]!.fillTextCalls.find((c) => c.text.startsWith('SPD '));
    expect(aeroLine?.text).toContain('DF 1000.0 kg');
    expect(aeroLine?.text).toContain('DRAG 200.0 kg');
  });

  it('releases composite canvas backing store in finally even when drawImage or toBlob fails', async () => {
    const drawFailCanvases = installMockCanvas({ failDrawImage: true });
    await expect(
      exportEngineeringPoster({
        source: {} as CanvasImageSource,
        sourceWidth: 800,
        sourceHeight: 600,
        config: createDefaultRigConfig(),
        staticFeatures: null,
        telemetry: baseTelemetry,
        triggerDownload: false,
      }),
    ).rejects.toThrow('Simulated drawImage failure');
    expect(drawFailCanvases[0]!.width).toBe(0);
    expect(drawFailCanvases[0]!.height).toBe(0);

    const blobFailCanvases = installMockCanvas({ failToBlob: true });
    await expect(
      exportEngineeringPoster({
        source: {} as CanvasImageSource,
        sourceWidth: 800,
        sourceHeight: 600,
        config: createDefaultRigConfig(),
        staticFeatures: null,
        telemetry: baseTelemetry,
        triggerDownload: false,
      }),
    ).rejects.toThrow('Failed to encode engineering poster PNG');
    expect(blobFailCanvases[0]!.width).toBe(0);
    expect(blobFailCanvases[0]!.height).toBe(0);
  });
});
