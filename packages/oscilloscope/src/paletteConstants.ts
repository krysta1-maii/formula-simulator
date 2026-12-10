export type FrictionTireState = 'NORMAL' | 'SLIDE' | 'LOCK' | 'SPIN' | 'AIR';
export type FrictionCornerKey = 'FL' | 'FR' | 'RL' | 'RR';

export const FRICTION_CORNER_KEYS: readonly [
  FrictionCornerKey,
  FrictionCornerKey,
  FrictionCornerKey,
  FrictionCornerKey,
] = Object.freeze(['FL', 'FR', 'RL', 'RR'] as const);

export const FRICTION_STATE_COLORS: Readonly<Record<FrictionTireState, string>> = Object.freeze({
  NORMAL: '#45d9c8',
  SLIDE: '#ffbe5c',
  LOCK: '#ff5a52',
  SPIN: '#ff865d',
  AIR: '#667589',
});

export const FRICTION_STATE_LABELS: Readonly<Record<FrictionTireState, string>> = Object.freeze({
  NORMAL: 'GRIP',
  SLIDE: 'SLIDE 极限',
  LOCK: 'LOCK 抱死',
  SPIN: 'SPIN 空转',
  AIR: 'AIR 腾空',
});

export const SUSPENDED_OVERLAY_STYLE = Object.freeze({
  scrimCss: 'rgba(11, 17, 26, 0.62)',
  scrimRgba: Object.freeze([11 / 255, 17 / 255, 26 / 255, 0.62] as const),
  stripeCss: 'rgba(151, 167, 185, 0.08)',
  stripeRgba: Object.freeze([151 / 255, 167 / 255, 185 / 255, 0.08] as const),
  borderCss: 'rgba(151, 167, 185, 0.28)',
  borderRgba: Object.freeze([151 / 255, 167 / 255, 185 / 255, 0.28] as const),
  badgeBgCss: 'rgba(15, 23, 34, 0.88)',
  badgeTextCss: 'rgba(203, 213, 225, 0.92)',
} as const);
