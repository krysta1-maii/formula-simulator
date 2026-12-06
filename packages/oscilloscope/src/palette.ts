import { FRICTION_STATE_COLORS, type FrictionCornerKey, type FrictionTireState } from './frictionCircles';
import { OSCILLOSCOPE_CHANNEL_GROUPS, parseHexColor } from './series';

export interface OscilloscopeSurfacePalette {
  readonly backdropTop: string;
  readonly backdropMid: string;
  readonly backdropBottom: string;
  readonly vignetteInner: string;
  readonly vignetteOuter: string;
  readonly cardBg: string;
  readonly cardBorder: string;
}

export interface OscilloscopeGridPalette {
  readonly line: string;
  readonly divider: string;
  readonly axis: string;
  readonly referenceRing: string;
  readonly cursor: string;
}

export interface OscilloscopeTextPalette {
  readonly primary: string;
  readonly body: string;
  readonly secondary: string;
  readonly muted: string;
  readonly subtle: string;
}

export interface OscilloscopeSemanticPalette {
  readonly data: string;
  readonly accent: string;
  readonly accentStrong: string;
  readonly warn: string;
  readonly danger: string;
}

export interface OscilloscopeTracePalette {
  readonly primary: string;
  readonly secondary: string;
  readonly tertiary: string;
  readonly quaternary: string;
  readonly accent: string;
  readonly danger: string;
  readonly neutral: string;
}

export interface OscilloscopeCarpetPalette {
  readonly viridisStops: readonly [string, string, string];
  readonly contourLine: string;
  readonly selectedCell: string;
  readonly hoveredCell: string;
  readonly emptyCell: string;
  readonly errorCell: string;
}

export interface OscilloscopePalette {
  readonly canvasBg: string;
  readonly canvasBgRgba: readonly [number, number, number, number];
  readonly surface: OscilloscopeSurfacePalette;
  readonly grid: OscilloscopeGridPalette;
  readonly text: OscilloscopeTextPalette;
  readonly semantic: OscilloscopeSemanticPalette;
  readonly traces: OscilloscopeTracePalette;
  readonly corners: Readonly<Record<FrictionCornerKey, string>>;
  readonly frictionStates: Readonly<Record<FrictionTireState, string>>;
  readonly carpet: OscilloscopeCarpetPalette;
}

const CANVAS_BG = '#070c12';

const LOAD_TRACES = OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces;
const RIDE_TRACES = OSCILLOSCOPE_CHANNEL_GROUPS.ride.traces;
const FORCE_TRACES = OSCILLOSCOPE_CHANNEL_GROUPS.forces.traces;
const SPEED_TRACES = OSCILLOSCOPE_CHANNEL_GROUPS.speed.traces;

/**
 * Single source of truth for non-CSS oscilloscope, friction-circle, carpet-plot,
 * and engineering-poster canvas drawing surfaces.
 * Injected from the web app composition root so UI components and domain exporters
 * never scatter internal drawing-surface color literals.
 */
export const OSCILLOSCOPE_PALETTE: OscilloscopePalette = Object.freeze({
  canvasBg: CANVAS_BG,
  canvasBgRgba: parseHexColor(CANVAS_BG, 1),
  surface: Object.freeze({
    backdropTop: '#0b111a',
    backdropMid: CANVAS_BG,
    backdropBottom: '#04070b',
    vignetteInner: 'rgba(0,0,0,0)',
    vignetteOuter: 'rgba(0,0,0,0.34)',
    cardBg: 'rgba(6,10,15,0.84)',
    cardBorder: 'rgba(255,255,255,0.14)',
  }),
  grid: Object.freeze({
    line: 'rgba(130,144,163,0.15)',
    divider: 'rgba(255,255,255,0.08)',
    axis: 'rgba(255,255,255,0.12)',
    referenceRing: 'rgba(130,144,163,0.28)',
    cursor: 'rgba(255,176,66,0.92)',
  }),
  text: Object.freeze({
    primary: 'rgba(236,241,246,0.95)',
    body: 'rgba(232,238,245,0.94)',
    secondary: 'rgba(156,184,214,0.92)',
    muted: 'rgba(151,167,185,0.85)',
    subtle: 'rgba(151,167,185,0.88)',
  }),
  semantic: Object.freeze({
    data: LOAD_TRACES[0]!.color,
    accent: RIDE_TRACES[2]!.color,
    accentStrong: 'rgba(255,103,56,0.95)',
    warn: FRICTION_STATE_COLORS.SLIDE,
    danger: FORCE_TRACES[3]!.color,
  }),
  traces: Object.freeze({
    primary: LOAD_TRACES[0]!.color,
    secondary: LOAD_TRACES[1]!.color,
    tertiary: LOAD_TRACES[2]!.color,
    quaternary: LOAD_TRACES[3]!.color,
    accent: RIDE_TRACES[2]!.color,
    danger: FORCE_TRACES[3]!.color,
    neutral: SPEED_TRACES[0]!.color,
  }),
  corners: Object.freeze({
    FL: LOAD_TRACES[0]!.color,
    FR: LOAD_TRACES[1]!.color,
    RL: LOAD_TRACES[2]!.color,
    RR: LOAD_TRACES[3]!.color,
  }),
  frictionStates: FRICTION_STATE_COLORS,
  carpet: Object.freeze({
    viridisStops: Object.freeze(['#440154', '#21918c', '#fde725'] as const),
    contourLine: 'rgba(245, 250, 255, 0.55)',
    selectedCell: '#ffb042',
    hoveredCell: 'rgba(255,255,255,0.9)',
    emptyCell: '#131a24',
    errorCell: '#361b22',
  }),
});

export type PresetLineStyle = 'solid' | 'long-dash' | 'dash-dot' | 'short-dash';

export interface PresetOverlayStyleSpec {
  readonly index: number;
  readonly color: string;
  readonly rgba: readonly [number, number, number, number];
  readonly lineStyle: PresetLineStyle;
  readonly alpha: number;
  readonly widthPx: number;
}

/**
 * High-contrast 4-preset overlay style table for multi-preset comparison lanes
 * and G-G grip envelope overlays (distinguished by hue + dash cadence).
 */
export const PRESET_OVERLAY_PALETTE: readonly [
  PresetOverlayStyleSpec,
  PresetOverlayStyleSpec,
  PresetOverlayStyleSpec,
  PresetOverlayStyleSpec,
] = Object.freeze([
  Object.freeze({
    index: 0,
    color: '#45d9c8',
    rgba: parseHexColor('#45d9c8', 1),
    lineStyle: 'solid',
    alpha: 1.0,
    widthPx: 1.8,
  }),
  Object.freeze({
    index: 1,
    color: '#ffb042',
    rgba: parseHexColor('#ffb042', 0.92),
    lineStyle: 'long-dash',
    alpha: 0.92,
    widthPx: 1.55,
  }),
  Object.freeze({
    index: 2,
    color: '#e86bff',
    rgba: parseHexColor('#e86bff', 0.88),
    lineStyle: 'dash-dot',
    alpha: 0.88,
    widthPx: 1.45,
  }),
  Object.freeze({
    index: 3,
    color: '#7aa7ff',
    rgba: parseHexColor('#7aa7ff', 0.84),
    lineStyle: 'short-dash',
    alpha: 0.84,
    widthPx: 1.35,
  }),
] as const);

export const KEYPOINT_EVENT_PALETTE = Object.freeze({
  bottomingBand: 'rgba(255, 90, 82, 0.16)',
  liftedBand: 'rgba(151, 167, 185, 0.16)',
  lockupBand: 'rgba(255, 190, 92, 0.18)',
  departureBand: 'rgba(255, 59, 48, 0.24)',
  departureFlag: '#ff453a',
  lockupFlag: '#ffbe5c',
  peakLoadFlag: '#6eb2ff',
  minRideHeightFlag: '#ff865d',
  stepResponseFlag: '#45d9c8',
  caliperBand: 'rgba(110, 178, 255, 0.12)',
  caliperLine: 'rgba(110, 178, 255, 0.85)',
} as const);
