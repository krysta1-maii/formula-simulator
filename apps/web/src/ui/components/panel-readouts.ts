import type { LoadUnit, StaticFeatures } from '@fs01/protocol';
import { evaluateBalanceVerdict } from '../../domain/rules';
import { formatLoad, formatSigned } from './format';
import type { ParamSliderId } from './param-metadata';

export interface StaticParamReadout {
  readonly label: string;
  readonly value: string;
}

export interface RightPanelVerdict {
  readonly headline: string;
  readonly detail: string;
  readonly oversteer: boolean;
}

/**
 * Builds a concise one-line Chinese balance conclusion + quantitative sub-line
 * from low-frequency `StaticFeatures` for the top of `RightPanel` (P4-C).
 */
export function buildRightPanelVerdict(sf: StaticFeatures | null): RightPanelVerdict {
  const verdict = evaluateBalanceVerdict(sf);
  if (!verdict) {
    return {
      headline: '等待物理内核就绪…',
      detail: '加载静态调校特征中',
      oversteer: false,
    };
  }

  let headline: string;
  if (verdict.mechanicalKind === 'understeer') {
    headline =
      verdict.aeroKind === 'frontBias'
        ? '低速偏转向不足 · 高速前移'
        : '稳态偏转向不足';
  } else if (verdict.mechanicalKind === 'oversteer') {
    headline =
      verdict.aeroKind === 'rearStable'
        ? '低速偏转向过度 · 高速后稳'
        : '稳态偏转向过度';
  } else if (verdict.aeroKind === 'frontBias') {
    headline = '机械中性 · 高速气动偏前';
  } else if (verdict.aeroKind === 'rearStable') {
    headline = '机械中性 · 高速气动后稳';
  } else {
    headline = '稳态机械与气动均衡';
  }

  const detail = `${verdict.mechanicalLabel} ${formatSigned(verdict.mechanicalDeltaPct, 1)}% · ${verdict.aeroLabel} ${formatSigned(verdict.aeroDeltaPct, 1)}%`;

  return {
    headline,
    detail,
    oversteer: verdict.oversteer,
  };
}

/**
 * Builds a concise, plain-language Chinese guidance explanation of the current static
 * balance, aero shift, and suspension platform for RightPanel's expandable verdict (P4-G).
 * Subscribes strictly to low-frequency `StaticFeatures` (zero 60 Hz telemetry overhead).
 */
export function buildRightPanelExplanation(sf: StaticFeatures | null): string {
  const verdict = evaluateBalanceVerdict(sf);
  if (!sf || !verdict) {
    return '正在等待物理求解器返回静态调校特征，就绪后将自动生成机械与气动平衡解读。';
  }

  const mechSentence =
    verdict.mechanicalKind === 'understeer'
      ? `前轴刚度比（${sf.frontRollStiffnessPct.toFixed(1)}%）高于静载前轴比（${sf.frontWeightPct.toFixed(1)}%），中低速弯前轮横向载荷转移更大，呈机械推头倾向，可通过软化前防倾杆或调硬后防倾杆提升入弯指向性。`
      : verdict.mechanicalKind === 'oversteer'
        ? `前轴刚度比（${sf.frontRollStiffnessPct.toFixed(1)}%）低于静载前轴比（${sf.frontWeightPct.toFixed(1)}%），弯中后轮更早接近附着极限、呈机械甩尾倾向，可通过调硬前防倾杆或软化后防倾杆增强出弯稳定性。`
        : `前轴刚度比（${sf.frontRollStiffnessPct.toFixed(1)}%）与静载前轴比（${sf.frontWeightPct.toFixed(1)}%）接近匹配，中低速机械平衡中性，前后轴抓地利用率均衡。`;

  const dfKn = (sf.downforceAt300N / 1000).toFixed(2);
  const aeroSentence =
    verdict.aeroKind === 'frontBias'
      ? `300 km/h 基准下压力 ${dfKn} kN，气动平衡（${sf.aeroBalancePct.toFixed(1)}%）前移，高速弯车头更敏锐但需留意车尾稳定性。`
      : verdict.aeroKind === 'rearStable'
        ? `300 km/h 基准下压力 ${dfKn} kN，气动平衡（${sf.aeroBalancePct.toFixed(1)}%）偏后，高速弯车尾下压更稳、抗甩尾余量充足。`
        : `300 km/h 基准下压力 ${dfKn} kN，气动平衡（${sf.aeroBalancePct.toFixed(1)}%）与静载中心接近，随车速升高平衡偏移较小。`;

  const rakeMm = sf.rideHeightStaticMm.rear - sf.rideHeightStaticMm.front;
  const platformSentence = `当前升沉固有频率 ${sf.frequencies.heave.toFixed(1)} Hz、升沉阻尼比 ${sf.heaveDampingRatio.toFixed(2)}，静态前倾差 ${formatSigned(rakeMm, 0)} mm。`;

  return `${mechSentence}${aeroSentence}${platformSentence}`;
}

/**
 * Audited subset of the 35 `ParamSliderId`s whose physical static effect is directly
 * captured by `StaticFeatures` (updated only on BackendReady / ConfigAck, never at 60 Hz).
 *
 * The remaining 13 sliders (`brakeBias`, `cgHeight`, `wheelRadius`, `maxDriveTorque`,
 * `maxBrakeTorque`, `steerDeg`, `throttle`, `brake`, `speedKph`, `targetLatG`, `slope`,
 * `bank`, `surfaceGrip`) govern dynamic / inclined / real-time behavior not represented in
 * flat-reference `StaticFeatures`, so they intentionally omit a static response row.
 */
export const STATIC_READOUT_PARAM_IDS: readonly ParamSliderId[] = Object.freeze([
  'frontWeightPct',
  'aeroBalance',
  'aeroLevel',
  'arbFront',
  'arbRear',
  'cgLateral',
  'wheelRateF',
  'wheelRateR',
  'dampingF',
  'dampingR',
  'rideHeightF',
  'rideHeightR',
  'bumpStopGapF',
  'bumpStopGapR',
  'dryMass',
  'fuelMass',
  'wheelbase',
  'trackFront',
  'trackRear',
  'inertiaScale',
  'aeroRefClA',
  'aeroRefCdA',
]);

const STATIC_READOUT_PARAM_SET: ReadonlySet<ParamSliderId> = new Set(STATIC_READOUT_PARAM_IDS);

export function hasStaticParamReadout(id: ParamSliderId): boolean {
  return STATIC_READOUT_PARAM_SET.has(id);
}

function sumLevelLoads(sf: StaticFeatures): number {
  const ll = sf.levelLoads;
  if (!ll || ll.length < 4) return 0;
  return (ll[0] ?? 0) + (ll[1] ?? 0) + (ll[2] ?? 0) + (ll[3] ?? 0);
}

/**
 * Resolves a concise, physically accurate static response readout for a parameter slider
 * strictly from low-frequency `StaticFeatures` (ZERO 60 Hz `telemetry.*` dependency).
 */
export function resolveStaticParamReadout(
  id: ParamSliderId,
  sf: StaticFeatures | null,
  units: LoadUnit,
): StaticParamReadout | null {
  if (!sf || !STATIC_READOUT_PARAM_SET.has(id)) return null;

  switch (id) {
    case 'frontWeightPct': {
      const ll = sf.levelLoads;
      if (!ll || ll.length < 4) return null;
      const frontAxle = (ll[0] ?? 0) + (ll[1] ?? 0);
      const rearAxle = (ll[2] ?? 0) + (ll[3] ?? 0);
      return {
        label: '静态轴荷 F/R',
        value: `${formatLoad(frontAxle, units)} / ${formatLoad(rearAxle, units)} ${units}`,
      };
    }

    case 'aeroBalance': {
      const verdict = evaluateBalanceVerdict(sf);
      if (!verdict) return null;
      return {
        label: '相对质心气动偏置',
        value: `${verdict.aeroLabel} ${formatSigned(verdict.aeroDeltaPct, 1)}%`,
      };
    }

    case 'aeroLevel':
      return {
        label: '300 km/h 下压/阻',
        value: `${(sf.downforceAt300N / 1000).toFixed(2)} / ${(sf.dragAt300N / 1000).toFixed(2)} kN`,
      };

    case 'arbFront':
    case 'arbRear':
      return {
        label: '前侧倾刚度 · 侧倾频',
        value: `${sf.frontRollStiffnessPct.toFixed(1)}% · ${sf.frequencies.roll.toFixed(2)} Hz`,
      };

    case 'cgLateral': {
      const total = sumLevelLoads(sf);
      if (total <= 1e-6) return null;
      const leftPct = (((sf.levelLoads[0] ?? 0) + (sf.levelLoads[2] ?? 0)) / total) * 100;
      return {
        label: '左右静载比',
        value: `${leftPct.toFixed(1)}% / ${(100 - leftPct).toFixed(1)}%`,
      };
    }

    case 'wheelRateF':
    case 'wheelRateR':
      return {
        label: '前侧倾刚度 · 升沉频',
        value: `${sf.frontRollStiffnessPct.toFixed(1)}% · ${sf.frequencies.heave.toFixed(2)} Hz`,
      };

    case 'dampingF':
      return {
        label: '整车升沉阻尼 ζh',
        value: `${sf.heaveDampingRatio.toFixed(2)} (前 ${sf.dampingRatio.front.toFixed(2)})`,
      };

    case 'dampingR':
      return {
        label: '整车升沉阻尼 ζh',
        value: `${sf.heaveDampingRatio.toFixed(2)} (后 ${sf.dampingRatio.rear.toFixed(2)})`,
      };

    case 'rideHeightF':
    case 'rideHeightR': {
      const rakeMm = sf.rideHeightStaticMm.rear - sf.rideHeightStaticMm.front;
      return {
        label: '静态前倾差 (后−前)',
        value: `${formatSigned(rakeMm, 0)} mm`,
      };
    }

    case 'bumpStopGapF':
      return {
        label: '前限位 / 静车高',
        value: `${sf.bumpStopGapMm.front.toFixed(0)} / ${sf.rideHeightStaticMm.front.toFixed(0)} mm`,
      };

    case 'bumpStopGapR':
      return {
        label: '后限位 / 静车高',
        value: `${sf.bumpStopGapMm.rear.toFixed(0)} / ${sf.rideHeightStaticMm.rear.toFixed(0)} mm`,
      };

    case 'dryMass':
    case 'fuelMass': {
      const total = sumLevelLoads(sf);
      return {
        label: '静态总重 · 升沉频',
        value: `${formatLoad(total, units)} ${units} · ${sf.frequencies.heave.toFixed(2)} Hz`,
      };
    }

    case 'wheelbase':
      return {
        label: '俯仰固有频率 θ',
        value: `${sf.frequencies.pitch.toFixed(2)} Hz`,
      };

    case 'trackFront':
    case 'trackRear':
      return {
        label: '前侧倾刚度 · 侧倾频',
        value: `${sf.frontRollStiffnessPct.toFixed(1)}% · ${sf.frequencies.roll.toFixed(2)} Hz`,
      };

    case 'inertiaScale':
      return {
        label: '侧倾 / 俯仰固有频',
        value: `${sf.frequencies.roll.toFixed(2)} / ${sf.frequencies.pitch.toFixed(2)} Hz`,
      };

    case 'aeroRefClA':
      return {
        label: '有效 ClA · 300 下压',
        value: `${sf.aeroClA.toFixed(2)} m² · ${(sf.downforceAt300N / 1000).toFixed(2)} kN`,
      };

    case 'aeroRefCdA':
      return {
        label: '有效 CdA · 300 阻力',
        value: `${sf.aeroCdA.toFixed(2)} m² · ${(sf.dragAt300N / 1000).toFixed(2)} kN`,
      };

    default:
      return null;
  }
}
