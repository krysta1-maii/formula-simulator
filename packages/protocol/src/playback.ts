import { DEFAULT_GRAPHICS_SETTINGS, type GraphicsSettingsV1 } from './graphics';
import type { LoadUnit } from './schema';

declare const SIM_TIME_SEC_BRAND: unique symbol;
declare const ALIGNED_VIEW_TIME_SEC_BRAND: unique symbol;

export type SimTimeSec = number & { readonly [SIM_TIME_SEC_BRAND]: 'SimTimeSec' };
export type AlignedViewTimeSec = number & {
  readonly [ALIGNED_VIEW_TIME_SEC_BRAND]: 'AlignedViewTimeSec';
};

export function asSimTimeSec(value: number): SimTimeSec {
  return value as SimTimeSec;
}

export function asAlignedViewTimeSec(value: number): AlignedViewTimeSec {
  return value as AlignedViewTimeSec;
}

export function toAlignedViewTimeSec(
  simTimeSec: SimTimeSec,
  triggerTimeSec: number,
  aligned = true,
): AlignedViewTimeSec {
  if (!aligned || !Number.isFinite(triggerTimeSec)) {
    return simTimeSec as unknown as AlignedViewTimeSec;
  }
  return (simTimeSec - triggerTimeSec) as AlignedViewTimeSec;
}

export function toSimTimeSec(
  viewTimeSec: AlignedViewTimeSec,
  triggerTimeSec: number,
  aligned = true,
): SimTimeSec {
  if (!aligned || !Number.isFinite(triggerTimeSec)) {
    return viewTimeSec as unknown as SimTimeSec;
  }
  return (viewTimeSec + triggerTimeSec) as SimTimeSec;
}

export type PlaybackRate = 0.1 | 0.25 | 0.5 | 1 | 2;
export type PlaybackMode = 'paused' | 'playing';

export const PLAYBACK_RATES = Object.freeze([
  0.1,
  0.25,
  0.5,
  1,
  2,
] as const satisfies readonly PlaybackRate[]);

export const PLAYBACK_MODES = Object.freeze([
  'paused',
  'playing',
] as const satisfies readonly PlaybackMode[]);

export interface PlaybackStateV1 {
  mode: PlaybackMode;
  cursorTimeS: number;
  cursorSampleIndex: number;
  durationS: number;
  activeExcitationDurationS: number;
  loop: boolean;
  rate: PlaybackRate;
  focusTrackId: string | null;
  suspended: boolean;
}

export interface SceneOverlaysV1 {
  opaqueBody: boolean;
  opaqueWheels: boolean;
  elasticLayer: boolean;
  linkageLayer: boolean;
  showLabels: boolean;
  showLoads: boolean;
  showTireForces: boolean;
  showCG: boolean;
  showAeroCoP: boolean;
  showAeroFlow: boolean;
}

export interface DisplayPreferencesV1 {
  showBrakeGlow: boolean;
  showSparks: boolean;
  showTireMarks: boolean;
  units: LoadUnit;
  graphics: GraphicsSettingsV1;
}

export const SCENE_OVERLAY_FIELDS = Object.freeze([
  'opaqueBody',
  'opaqueWheels',
  'elasticLayer',
  'linkageLayer',
  'showLabels',
  'showLoads',
  'showTireForces',
  'showCG',
  'showAeroCoP',
  'showAeroFlow',
] as const satisfies readonly (keyof SceneOverlaysV1)[]);

export const DISPLAY_PREFERENCES_FIELDS = Object.freeze([
  'showBrakeGlow',
  'showSparks',
  'showTireMarks',
  'units',
  'graphics',
] as const satisfies readonly (keyof DisplayPreferencesV1)[]);

export function createDefaultPlaybackState(): PlaybackStateV1 {
  return {
    mode: 'paused',
    cursorTimeS: 0,
    cursorSampleIndex: 0,
    durationS: 0,
    activeExcitationDurationS: 0,
    loop: false,
    rate: 1,
    focusTrackId: null,
    suspended: false,
  };
}

export const DEFAULT_PLAYBACK_STATE: Readonly<PlaybackStateV1> = Object.freeze(
  createDefaultPlaybackState(),
);

export function createDefaultSceneOverlays(): SceneOverlaysV1 {
  return {
    opaqueBody: true,
    opaqueWheels: true,
    elasticLayer: false,
    linkageLayer: false,
    showLabels: false,
    showLoads: true,
    showTireForces: true,
    showCG: true,
    showAeroCoP: true,
    showAeroFlow: true,
  };
}

export const DEFAULT_SCENE_OVERLAYS: Readonly<SceneOverlaysV1> = Object.freeze(
  createDefaultSceneOverlays(),
);

export function createDefaultDisplayPreferences(): DisplayPreferencesV1 {
  return {
    showBrakeGlow: true,
    showSparks: true,
    showTireMarks: true,
    units: 'N',
    graphics: { ...DEFAULT_GRAPHICS_SETTINGS },
  };
}

export const DEFAULT_DISPLAY_PREFERENCES: Readonly<DisplayPreferencesV1> = Object.freeze({
  ...createDefaultDisplayPreferences(),
  graphics: DEFAULT_GRAPHICS_SETTINGS,
});

export function isPlaybackRate(value: unknown): value is PlaybackRate {
  return value === 0.1 || value === 0.25 || value === 0.5 || value === 1 || value === 2;
}

export function isEventFlagAligned(
  state: Readonly<PlaybackStateV1>,
  flagTimeS: SimTimeSec,
  toleranceS = 0.005,
): boolean {
  if (state.suspended || state.mode !== 'paused' || !Number.isFinite(flagTimeS)) return false;
  return Math.abs(state.cursorTimeS - flagTimeS) < toleranceS;
}

export function isCursorAtStartAligned(state: Readonly<PlaybackStateV1>): boolean {
  if (state.suspended || state.durationS <= 0) return false;
  return Math.abs(state.cursorTimeS) < 1e-6;
}
