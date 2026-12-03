import { isSummaryDeltaBetter, type SeriesSummaryDelta } from '@fs01/oscilloscope';
import type { LoadUnit } from '@fs01/protocol';

export const GRAVITY = 9.80665;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeSignedZero(value: number, digits: number): number {
  const threshold = Math.pow(10, -digits) * 0.5;
  return Math.abs(value) < threshold ? 0 : value;
}

function signedPrefix(clean: number): string {
  return clean > 0 ? '+' : clean < 0 ? '−' : '';
}

/**
 * Fixed-precision signed formatter with unified signless zero policy:
 * values rounding to zero (`+0`, `-0`, or `|v| < 0.5 * 10^-digits`) emit no sign (`0.0`),
 * positives emit `+`, negatives emit Unicode minus `−` (U+2212), non-finite emits `—`.
 */
export function formatSigned(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const clean = normalizeSignedZero(value, digits);
  return `${signedPrefix(clean)}${Math.abs(clean).toFixed(digits)}`;
}

/**
 * Compact numeric formatter shared by oscilloscope readouts and KPI cards:
 * `>= 1000` -> rounded integer, `>= 100` -> 0 decimals, `< 100` -> `digits` decimals
 * with `-0` normalized to `0`.
 */
export function fmtCompact(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1000) return String(Math.round(value));
  if (abs >= 100) return value.toFixed(0);
  return normalizeSignedZero(value, digits).toFixed(digits);
}

/**
 * Compact signed formatter sharing the exact signless zero policy of `formatSigned`.
 */
export function fmtSigned(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const clean = normalizeSignedZero(value, digits);
  return `${signedPrefix(clean)}${fmtCompact(Math.abs(clean), digits)}`;
}

/**
 * Maps an oscilloscope summary delta to its semantic KPI CSS class.
 */
export function deltaClass(
  metric: keyof SeriesSummaryDelta,
  deltaVal: number | undefined | null,
): string {
  if (deltaVal === undefined || deltaVal === null || !Number.isFinite(deltaVal)) {
    return 'osc-kpi-delta';
  }
  const better = isSummaryDeltaBetter(metric, deltaVal);
  if (better === true) return 'osc-kpi-delta is-better';
  if (better === false) return 'osc-kpi-delta is-worse';
  return 'osc-kpi-delta';
}

export function formatLoad(newtons: number, units: LoadUnit): string {
  if (!Number.isFinite(newtons)) return '—';
  if (units === 'kg') {
    const kg = newtons / GRAVITY;
    return (Math.abs(kg) < 0.05 ? 0 : kg).toFixed(1);
  }
  return String(Math.abs(newtons) < 0.5 ? 0 : Math.round(newtons));
}

export function formatSignedLoad(newtons: number, units: LoadUnit): string {
  if (!Number.isFinite(newtons)) return '—';
  if (units === 'kg') {
    return formatSigned(newtons / GRAVITY, 1);
  }
  return formatSigned(newtons, 0);
}

export function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

export function tireStatusText(code: number): { label: string; cls: string } {
  switch (Math.round(code)) {
    case 1:
      return { label: 'LIFT', cls: 'is-lift' };
    case 2:
      return { label: 'LOCK', cls: 'is-lock' };
    case 3:
      return { label: 'SPIN', cls: 'is-spin' };
    case 4:
      return { label: 'SLIDE', cls: 'is-slide' };
    default:
      return { label: 'GRIP', cls: '' };
  }
}

export const PARAM_DEFAULTS = {
  // Spec
  wheelbase: 3.4,
  trackFront: 1.6,
  trackRear: 1.51,
  wheelRadius: 0.355,
  dryMass: 798,
  inertiaScale: 1.0,
  maxDriveTorque: 4200,
  maxBrakeTorque: 14000,
  aeroRefClA: 3.6,
  aeroRefCdA: 1.1,
  // Setup
  fuelMass: 0,
  frontWeightPct: 45.5,
  cgHeight: 0.3,
  cgLateral: 0,
  wheelRateF: 140,
  wheelRateR: 160,
  dampingF: 0.35,
  dampingR: 0.38,
  arbFront: 60,
  arbRear: 60,
  rideHeightF: 30,
  rideHeightR: 45,
  bumpStopGapF: 50,
  bumpStopGapR: 55,
  brakeBias: 56,
  aeroLevel: 65,
  aeroBalance: 44,
  // Condition
  slope: 0,
  bank: 0,
  surfaceGrip: 1.4,
  speedKph: 0,
  targetLatG: 0,
  // Input
  steerDeg: 0,
  throttle: 0,
  brake: 0,
} as const;
