import type { StaticFeatures } from '@fs01/protocol';

export const MECHANICAL_UNDERSTEER_THRESHOLD_PCT = 2.5;
export const MECHANICAL_OVERSTEER_THRESHOLD_PCT = -1.5;
export const AERO_FRONT_BIAS_THRESHOLD_PCT = 1.5;
export const AERO_REAR_STABLE_THRESHOLD_PCT = -1.5;

export type MechanicalBalanceKind = 'understeer' | 'oversteer' | 'neutral';
export type AeroBalanceKind = 'frontBias' | 'rearStable' | 'neutral';

export type BalanceFeaturesInput = Pick<
  StaticFeatures,
  'frontRollStiffnessPct' | 'frontWeightPct' | 'aeroBalancePct'
>;

export interface BalanceVerdict {
  readonly mechanicalDeltaPct: number;
  readonly aeroDeltaPct: number;
  readonly mechanicalKind: MechanicalBalanceKind;
  readonly aeroKind: AeroBalanceKind;
  readonly mechanicalLabel: string;
  readonly aeroLabel: string;
  readonly oversteer: boolean;
}

export interface BalanceSummary {
  readonly text: string;
  readonly oversteer: boolean;
}

function defaultFormatSigned(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const threshold = Math.pow(10, -digits) * 0.5;
  const clean = Math.abs(value) < threshold ? 0 : value;
  const sign = clean > 0 ? '+' : clean < 0 ? '−' : '+';
  return `${sign}${Math.abs(clean).toFixed(digits)}`;
}

export function evaluateBalanceVerdict(
  features: BalanceFeaturesInput | null | undefined,
): BalanceVerdict | null {
  if (!features) return null;

  const mechanicalDeltaPct = features.frontRollStiffnessPct - features.frontWeightPct;
  const aeroDeltaPct = features.aeroBalancePct - features.frontWeightPct;

  let mechanicalKind: MechanicalBalanceKind;
  let mechanicalLabel: string;
  if (mechanicalDeltaPct > MECHANICAL_UNDERSTEER_THRESHOLD_PCT) {
    mechanicalKind = 'understeer';
    mechanicalLabel = '机械推头';
  } else if (mechanicalDeltaPct < MECHANICAL_OVERSTEER_THRESHOLD_PCT) {
    mechanicalKind = 'oversteer';
    mechanicalLabel = '机械甩尾';
  } else {
    mechanicalKind = 'neutral';
    mechanicalLabel = '机械中性';
  }

  let aeroKind: AeroBalanceKind;
  let aeroLabel: string;
  if (aeroDeltaPct > AERO_FRONT_BIAS_THRESHOLD_PCT) {
    aeroKind = 'frontBias';
    aeroLabel = '气动前偏';
  } else if (aeroDeltaPct < AERO_REAR_STABLE_THRESHOLD_PCT) {
    aeroKind = 'rearStable';
    aeroLabel = '气动后稳';
  } else {
    aeroKind = 'neutral';
    aeroLabel = '气动中性';
  }

  return {
    mechanicalDeltaPct,
    aeroDeltaPct,
    mechanicalKind,
    aeroKind,
    mechanicalLabel,
    aeroLabel,
    oversteer: mechanicalKind === 'oversteer',
  };
}

export function summarizeBalanceVerdict(
  features: BalanceFeaturesInput | null | undefined,
  formatSignedFn: (value: number, digits?: number) => string = defaultFormatSigned,
): BalanceSummary {
  const verdict = evaluateBalanceVerdict(features);
  if (!verdict) {
    return { text: '等待内核…', oversteer: false };
  }
  return {
    text: `${verdict.mechanicalLabel} ${formatSignedFn(verdict.mechanicalDeltaPct, 1)}% · ${verdict.aeroLabel} ${formatSignedFn(verdict.aeroDeltaPct, 1)}%`,
    oversteer: verdict.oversteer,
  };
}
