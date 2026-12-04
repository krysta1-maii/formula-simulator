import { isSummaryDeltaBetter, type SeriesSummaryDelta } from '@fs01/oscilloscope';

export {
  GRAVITY,
  clamp,
  fmtCompact,
  fmtSigned,
  formatInt,
  formatLoad,
  formatSigned,
  formatSignedLoad,
} from '../../domain/format';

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

export function tireStatusText(code: number): { label: string; cls: string } {
  switch (Math.round(code)) {
    case 1:
      return { label: '离地', cls: 'is-lift' };
    case 2:
      return { label: '锁死', cls: 'is-lock' };
    case 3:
      return { label: '空转', cls: 'is-spin' };
    case 4:
      return { label: '滑移', cls: 'is-slide' };
    default:
      return { label: '抓地', cls: '' };
  }
}
