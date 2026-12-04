import type { LoadUnit, StaticFeatures } from '@fs01/protocol';
import { formatSigned, formatSignedLoad } from '../format';

/**
 * Key static setup features captured alongside live scalars when locking Global Baseline A.
 */
export interface GlobalBaselineStaticMetrics {
  readonly frontWeightPct: number;
  readonly frontRollStiffnessPct: number;
  readonly aeroBalancePct: number;
  readonly downforceAt300N: number;
  readonly dragAt300N: number;
}

/**
 * All 13 RightPanel ground-truth live telemetry scalars captured in Global Baseline A.
 */
export interface GlobalBaselineLiveScalars {
  readonly heave: number;
  readonly roll: number;
  readonly pitch: number;
  readonly yawRate: number;
  readonly rhF: number;
  readonly rhR: number;
  readonly loadFL: number;
  readonly loadFR: number;
  readonly loadRL: number;
  readonly loadRR: number;
  readonly speedKph: number;
  readonly aeroDown: number;
  readonly aeroDrag: number;
}

/**
 * Immutable P4-F Global A/B baseline snapshot covering both static features and live scalars.
 */
export interface GlobalBaselineSnapshot {
  readonly label: string;
  readonly capturedAtMs: number;
  readonly simTimeSec: number;
  readonly staticFeatures: GlobalBaselineStaticMetrics | null;
  readonly scalars: GlobalBaselineLiveScalars;
}

export interface CaptureGlobalBaselineInput {
  readonly staticFeatures: StaticFeatures | null;
  readonly scalars: GlobalBaselineLiveScalars;
  readonly simTimeSec: number;
  readonly capturedAtMs?: number;
  readonly label?: string;
}

export function captureGlobalBaselineSnapshot(
  input: CaptureGlobalBaselineInput,
): GlobalBaselineSnapshot {
  const sf = input.staticFeatures;
  return {
    label: input.label ?? '基准 A',
    capturedAtMs: input.capturedAtMs ?? Date.now(),
    simTimeSec: input.simTimeSec,
    staticFeatures: sf
      ? {
          frontWeightPct: sf.frontWeightPct,
          frontRollStiffnessPct: sf.frontRollStiffnessPct,
          aeroBalancePct: sf.aeroBalancePct,
          downforceAt300N: sf.downforceAt300N,
          dragAt300N: sf.dragAt300N,
        }
      : null,
    scalars: {
      heave: input.scalars.heave,
      roll: input.scalars.roll,
      pitch: input.scalars.pitch,
      yawRate: input.scalars.yawRate,
      rhF: input.scalars.rhF,
      rhR: input.scalars.rhR,
      loadFL: input.scalars.loadFL,
      loadFR: input.scalars.loadFR,
      loadRL: input.scalars.loadRL,
      loadRR: input.scalars.loadRR,
      speedKph: input.scalars.speedKph,
      aeroDown: input.scalars.aeroDown,
      aeroDrag: input.scalars.aeroDrag,
    },
  };
}

export function computeBaselineTotalNormalLoad(scalars: GlobalBaselineLiveScalars): number {
  return scalars.loadFL + scalars.loadFR + scalars.loadRL + scalars.loadRR;
}

export function getBaselineCornerLoad(
  scalars: GlobalBaselineLiveScalars,
  index: 0 | 1 | 2 | 3,
): number {
  if (index === 0) return scalars.loadFL;
  if (index === 1) return scalars.loadFR;
  if (index === 2) return scalars.loadRL;
  return scalars.loadRR;
}

export type BaselineDeltaTone = 'up' | 'down' | 'flat';

export function baselineDeltaTone(
  current: number,
  baseline: number,
  zeroEps = 1e-4,
): BaselineDeltaTone {
  const diff = current - baseline;
  if (!Number.isFinite(diff) || Math.abs(diff) < zeroEps) return 'flat';
  return diff > 0 ? 'up' : 'down';
}

export function formatBaselineDelta(
  current: number,
  baseline: number,
  digits: number,
  suffix = '',
  zeroEps?: number,
): string {
  const diff = current - baseline;
  if (!Number.isFinite(diff)) return '—';
  const eps = zeroEps ?? 0.5 * Math.pow(10, -digits);
  if (Math.abs(diff) < eps) return `0${suffix}`;
  return `${formatSigned(diff, digits)}${suffix}`;
}

export function formatBaselineLoadDelta(
  currentN: number,
  baselineN: number,
  unit: LoadUnit,
): string {
  const diffN = currentN - baselineN;
  if (!Number.isFinite(diffN)) return '—';
  const epsN = unit === 'kg' ? 0.5 : 0.5;
  if (Math.abs(diffN) < epsN) return '0';
  return formatSignedLoad(diffN, unit);
}
