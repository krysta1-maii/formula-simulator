import type { LoadUnit, RigConfigV3, StaticFeatures } from '@fs01/protocol';
import { APP_VERSION } from '../persistence/defaults';
import { GRAVITY, formatLoad } from '../format';
import type { FileSink } from '../ports/file-sink';

export interface PosterTelemetrySnapshot {
  readonly simTime: number;
  readonly speedKph: number;
  readonly rideHeightFrontMm: number;
  readonly rideHeightRearMm: number;
  readonly downforceN: number;
  readonly dragN: number;
  readonly normalLoads: readonly [number, number, number, number];
  readonly accelLongG: number;
  readonly accelLatG: number;
}

export interface PosterPalette {
  readonly backdropTop: string;
  readonly backdropMid: string;
  readonly backdropBottom: string;
  readonly vignetteInner: string;
  readonly vignetteOuter: string;
  readonly titleText: string;
  readonly accent: string;
  readonly subtitleText: string;
  readonly cardBg: string;
  readonly cardBorder: string;
  readonly bodyText: string;
  readonly loadsText: string;
  readonly footerText: string;
}

export interface PosterExportOptions {
  /** Freshly captured 3D canvas or ImageBitmap from RendererEngine.captureFrame*(). */
  readonly source: CanvasImageSource;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly config: RigConfigV3;
  /** Optional UI display unit override (`'N'` or `'kg'`); defaults to `config.view.units`. */
  readonly units?: LoadUnit;
  readonly staticFeatures: StaticFeatures | null;
  readonly telemetry: PosterTelemetrySnapshot;
  /** Injected drawing-surface palette provided by the composition root. */
  readonly palette: PosterPalette;
  /** Optional injected binary file sink for native desktop save dialogs. */
  readonly fileSink?: FileSink;
  readonly triggerDownload?: boolean;
}

export interface PosterExportResult {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
  readonly fileName: string;
  readonly saved?: boolean;
}

function formatStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatLocalDate(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode engineering poster PNG'));
    }, 'image/png');
  });
}

/**
 * Composes an on-demand engineering poster PNG combining the live 3D frame with
 * chassis setup & telemetry callouts. Strictly on-demand (zero startup Canvas2D).
 */
export async function exportEngineeringPoster(
  options: PosterExportOptions,
): Promise<PosterExportResult> {
  const width = Math.max(320, Math.round(options.sourceWidth));
  const height = Math.max(240, Math.round(options.sourceHeight));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  let blob: Blob;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2D canvas context is unavailable for poster export');
    }

    const { palette } = options;

    // Dark studio backdrop gradient behind the rendered 3D frame.
    const background = ctx.createLinearGradient(0, 0, 0, height);
    background.addColorStop(0, palette.backdropTop);
    background.addColorStop(0.44, palette.backdropMid);
    background.addColorStop(1, palette.backdropBottom);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    ctx.drawImage(options.source, 0, 0, width, height);

    // Subtle edge vignette for technical callout legibility.
    const vignette = ctx.createRadialGradient(
      width / 2,
      height * 0.45,
      Math.min(width, height) * 0.2,
      width / 2,
      height * 0.45,
      Math.max(width, height) * 0.75,
    );
    vignette.addColorStop(0, palette.vignetteInner);
    vignette.addColorStop(1, palette.vignetteOuter);
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, width, height);

    const scale = Math.max(0.55, Math.min(1.6, Math.min(width / 470, height / 1000)));
    const pad = Math.round(34 * scale);
    const maxHeaderW = Math.max(80, width - pad * 2);

    // Header branding bar.
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = palette.titleText;
    ctx.font = `600 ${Math.round(22 * scale)}px "Helvetica Neue", Arial, sans-serif`;
    ctx.fillText('FS-01  /  DYNAMIC CHASSIS RIG', pad, pad + 26 * scale, maxHeaderW);
    ctx.fillStyle = palette.accent;
    ctx.fillRect(pad, pad + 37 * scale, 38 * scale, 3 * scale);
    ctx.fillStyle = palette.subtitleText;
    ctx.font = `500 ${Math.round(11 * scale)}px ui-monospace, monospace`;
    ctx.fillText(
      `FS-01 · v${APP_VERSION}  ·  SIX-DOF · 7-POST & MANEUVER  ·  ${formatLocalDate()}`,
      pad,
      pad + 58 * scale,
      maxHeaderW,
    );

    // Bottom-left engineering telemetry & setup summary card.
    const cardW = Math.min(Math.round(416 * scale), Math.max(200, width - pad * 2));
    const cardH = Math.min(Math.round(216 * scale), Math.max(120, height - pad * 2));
    const cardX = pad;
    const cardY = height - pad - cardH;
    ctx.fillStyle = palette.cardBg;
    drawRoundRect(ctx, cardX, cardY, cardW, cardH, 12 * scale);
    ctx.fill();
    ctx.strokeStyle = palette.cardBorder;
    ctx.lineWidth = Math.max(1, 1.2 * scale);
    ctx.stroke();

    const { spec, setup, condition, view } = options.config;
    const units = options.units ?? view.units;
    const { telemetry, staticFeatures } = options;
    const totalMass = spec.dryMass + setup.fuelMass;
    const lx = cardX + 18 * scale;
    let ly = cardY + 28 * scale;
    const lineStep = 21 * scale;
    const maxTextW = Math.max(80, cardW - 36 * scale);

    ctx.save();
    drawRoundRect(ctx, cardX, cardY, cardW, cardH, 12 * scale);
    ctx.clip();

    ctx.fillStyle = palette.accent;
    ctx.font = `600 ${Math.round(11 * scale)}px ui-monospace, monospace`;
    ctx.fillText(
      `${spec.chassisPreset.toUpperCase()} · ${condition.venue.toUpperCase()} · ${condition.regime.toUpperCase()} · t=${telemetry.simTime.toFixed(2)}s`,
      lx,
      ly,
      maxTextW,
    );

    ly += lineStep * 1.15;
    ctx.fillStyle = palette.bodyText;
    ctx.font = `500 ${Math.round(12 * scale)}px ui-monospace, monospace`;
    ctx.fillText(
      `MASS ${totalMass.toFixed(0)} kg (F ${setup.frontWeightPct.toFixed(1)}%) · TYRE ${setup.tireCompound} · BB ${setup.brakeBias.toFixed(1)}%`,
      lx,
      ly,
      maxTextW,
    );

    ly += lineStep;
    ctx.fillText(
      `SPR F/R ${setup.wheelRateF.toFixed(0)}/${setup.wheelRateR.toFixed(0)} N/mm · ARB ${setup.arbFront.toFixed(0)}/${setup.arbRear.toFixed(0)}%`,
      lx,
      ly,
      maxTextW,
    );

    ly += lineStep;
    ctx.fillText(
      `RH F/R ${telemetry.rideHeightFrontMm.toFixed(1)}/${telemetry.rideHeightRearMm.toFixed(1)} mm · AERO ${setup.aeroLevel.toFixed(0)}% (F ${setup.aeroBalance.toFixed(1)}%)`,
      lx,
      ly,
      maxTextW,
    );

    ly += lineStep;
    const dfText = units === 'kg'
      ? `${(telemetry.downforceN / GRAVITY).toFixed(1)} kg`
      : `${telemetry.downforceN.toFixed(0)} N`;
    const dragText = units === 'kg'
      ? `${(telemetry.dragN / GRAVITY).toFixed(1)} kg`
      : `${telemetry.dragN.toFixed(0)} N`;
    ctx.fillText(
      `SPD ${telemetry.speedKph.toFixed(1)} km/h · DF ${dfText} · DRAG ${dragText}`,
      lx,
      ly,
      maxTextW,
    );

    ly += lineStep;
    const [fl, fr, rl, rr] = telemetry.normalLoads;
    ctx.fillStyle = palette.loadsText;
    ctx.fillText(
      `LOADS FL ${formatLoad(fl, units)} · FR ${formatLoad(fr, units)} · RL ${formatLoad(rl, units)} · RR ${formatLoad(rr, units)} ${units}`,
      lx,
      ly,
      maxTextW,
    );

    ly += lineStep;
    const freqLine = staticFeatures
      ? `FREQ H/R/P ${staticFeatures.frequencies.heave.toFixed(2)}/${staticFeatures.frequencies.roll.toFixed(2)}/${staticFeatures.frequencies.pitch.toFixed(2)} Hz · ROLL F ${staticFeatures.frontRollStiffnessPct.toFixed(1)}%`
      : `ACCEL LONG ${telemetry.accelLongG.toFixed(2)} g · LAT ${telemetry.accelLatG.toFixed(2)} g`;
    ctx.fillStyle = palette.footerText;
    ctx.fillText(freqLine, lx, ly, maxTextW);
    ctx.restore();

    blob = await canvasToPngBlob(canvas);
  } finally {
    // Release full-resolution composite canvas backing store even if drawing/encoding fails.
    canvas.width = 0;
    canvas.height = 0;
  }
  const fileName = `fs01-rig-${formatStamp()}.png`;

  let saved = true;
  if (options.triggerDownload !== false) {
    if (options.fileSink?.hasNativeDialog) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const res = await options.fileSink.saveBinary('png', bytes, fileName);
      saved = res.saved;
    } else if (typeof URL !== 'undefined' && typeof document !== 'undefined') {
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }
  }

  return { blob, width, height, fileName, saved };
}
