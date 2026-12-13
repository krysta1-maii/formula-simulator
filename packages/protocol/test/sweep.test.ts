import { describe, expect, it } from 'vitest';
import type { SweepAxis, SweepCellOutcome, SweepMetric, SweepResult } from '../src/backend';
import {
  NUMERIC_SETUP_PATHS,
  SWEEP_CELL_OUTCOMES,
  SWEEP_METRIC_CATALOG,
  SWEEP_METRIC_IDS,
  isNumericSetupPath,
  isSettledSweepCellOutcome,
  resolveSweepAxisValues,
  sweepCellOutcomeFromCode,
  sweepCellOutcomeToCode,
  validateSweepResult,
} from '../src';
import { SETUP_V1_FIELDS } from '../src/schema';
import { SWEEP_MAX_AXIS_COUNT, SWEEP_MIN_AXIS_COUNT } from '../src/sweep';
import { makeSweepResult } from './fixtures';

function markNaNCell(result: SweepResult, cellIndex: number, status: number): void {
  result.cellStatus[cellIndex] = status;
  result.cellOutcome[cellIndex] =
    status === 1 ? 5 : status === 2 ? 7 : status === 4 ? 6 : 255;
  for (const metric of result.metrics) metric.values[cellIndex] = Number.NaN;
  const trim = result.cellTrim[cellIndex]!;
  trim.achievedLatG = Number.NaN;
  trim.maxLatG = Number.NaN;
}

describe('unified SweepAxis values over SetupV1 numeric axes', () => {
  it('covers every non-enum numeric field in SetupV1', () => {
    const expectedPaths = SETUP_V1_FIELDS
      .filter((f) => f !== 'tireCompound')
      .map((f) => `setup.${f}`);
    expect([...NUMERIC_SETUP_PATHS]).toEqual(expectedPaths);
    for (const path of expectedPaths) {
      expect(isNumericSetupPath(path)).toBe(true);
    }
    expect(isNumericSetupPath('setup.tireCompound')).toBe(false);
    expect(isNumericSetupPath('setup.wheelRateF')).toBe(false);
  });

  it('interpolates exact endpoints and accepts arbitrary finite L1 bounds without product box clamps', () => {
    const axis: SweepAxis = {
      path: 'setup.torsionRateF',
      start: 100.5,
      end: 9500.25,
      count: 16,
    };
    const values = resolveSweepAxisValues(axis);
    expect(values).toHaveLength(16);
    expect(values[0]).toBe(100.5);
    expect(values[15]).toBe(9500.25);
    for (let index = 1; index < 15; index += 1) {
      expect(values[index]).toBe(axis.start + (axis.end - axis.start) * index / 15);
    }

    const descending = resolveSweepAxisValues({
      path: 'setup.camberShimDegF',
      start: 2.5,
      end: -4.0,
      count: SWEEP_MIN_AXIS_COUNT,
    });
    expect(descending).toEqual([2.5, -4.0]);
  });

  it('rejects invalid counts, non-SetupV1 paths, non-finite endpoints, and prototype pollution keys', () => {
    const axis: SweepAxis = { path: 'setup.torsionRateF', start: 500, end: 2500, count: 16 };
    for (const invalid of [
      { ...axis, count: SWEEP_MIN_AXIS_COUNT - 1 },
      { ...axis, count: SWEEP_MAX_AXIS_COUNT + 1 },
      { ...axis, count: 16.5 },
      { ...axis, start: Number.NaN },
      { ...axis, end: Number.POSITIVE_INFINITY },
      { ...axis, path: 'setup.tireCompound' },
      { ...axis, path: 'setup.wheelRateF' },
      { ...axis, path: '__proto__' },
      Object.assign(Object.create(null), { ...axis, ['__proto__']: {} }),
    ]) {
      expect(() => resolveSweepAxisValues(invalid as SweepAxis)).toThrowError(
        expect.objectContaining({ code: 'E_SWEEP_INVALID' }),
      );
    }
  });
});

describe('sweep NaN validation at event and outbound result boundaries', () => {
  it('accepts NaN metric and trim fields for infeasible, failed, or cancelled cells', () => {
    const result = makeSweepResult('completed');
    markNaNCell(result, 0, 1);
    markNaNCell(result, 1, 2);
    markNaNCell(result, 2, 4);
    expect(validateSweepResult(result)).toBe(result);
  });

  it('accepts NaN for cancelled pending cells in results', () => {
    const result = makeSweepResult('cancelled');
    for (let index = 0; index < result.cellStatus.length; index += 1) {
      markNaNCell(result, index, 3);
    }
    expect(validateSweepResult(result)).toBe(result);
  });

  it('rejects NaN in successful cells and Infinity even in failed cells', () => {
    const badMetric = makeSweepResult('completed');
    badMetric.metrics[0]!.values[0] = Number.NaN;
    expect(() => validateSweepResult(badMetric)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    const badTrim = makeSweepResult('completed');
    badTrim.cellTrim[0]!.maxLatG = Number.NaN;
    expect(() => validateSweepResult(badTrim)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    const infinity = makeSweepResult('failed');
    markNaNCell(infinity, 0, 2);
    infinity.metrics[0]!.values[0] = Number.POSITIVE_INFINITY;
    expect(() => validateSweepResult(infinity)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
  });

  it('maps SweepCellOutcome 0..7 bidirectionally, exposes 14 C1 metrics, and enforces nullable settlingTimeS', () => {
    const expectedOutcomes: readonly SweepCellOutcome[] = [
      'settled',
      'stopped_and_settled',
      'unsettled_tail_cap',
      'global_time_cap',
      'departed_cutoff',
      'trim_unreachable',
      'plant_infeasible',
      'numerics_diverged',
    ];
    expect([...SWEEP_CELL_OUTCOMES]).toEqual(expectedOutcomes);
    for (let code = 0; code < expectedOutcomes.length; code += 1) {
      const outcome = expectedOutcomes[code]!;
      expect(sweepCellOutcomeFromCode(code)).toBe(outcome);
      expect(sweepCellOutcomeToCode(outcome)).toBe(code);
      expect(isSettledSweepCellOutcome(outcome)).toBe(code === 0 || code === 1);
      expect(isSettledSweepCellOutcome(code)).toBe(code === 0 || code === 1);
    }
    expect(sweepCellOutcomeFromCode(-1)).toBeNull();
    expect(sweepCellOutcomeFromCode(8)).toBeNull();
    expect(sweepCellOutcomeFromCode(255)).toBeNull();
    expect(sweepCellOutcomeFromCode(Number.NaN)).toBeNull();
    expect(sweepCellOutcomeFromCode(1.5)).toBeNull();
    expect(isSettledSweepCellOutcome(255)).toBe(false);
    expect(isSettledSweepCellOutcome(null)).toBe(false);
    expect(isSettledSweepCellOutcome(undefined)).toBe(false);

    const expectedMetrics: readonly SweepMetric[] = [
      'cplvN',
      'minGapMm',
      'minRideHeightMm',
      'bottomMs',
      'liftMs',
      'brakeDistM',
      'peakDecelG',
      'peakLatG',
      'trimLatGAbs',
      'yawDelayMs',
      'steadyUndersteerDeg',
      'settlingTimeS',
      'peakSteerCorrectionDeg',
      'peakLateralDriftM',
    ];
    expect([...SWEEP_METRIC_IDS]).toEqual(expectedMetrics);
    expect(SWEEP_METRIC_CATALOG.trimLatGAbs.label).toBe('配平侧向 G 幅值');
    expect(SWEEP_METRIC_CATALOG.peakSteerCorrectionDeg.label).toBe('峰值救车修正舵角');
    expect(SWEEP_METRIC_CATALOG.peakSteerCorrectionDeg.lowerIsBetter).toBe(true);
    expect(SWEEP_METRIC_CATALOG.peakLateralDriftM.label).toBe('峰值横向漂移');
    expect(SWEEP_METRIC_CATALOG.peakLateralDriftM.lowerIsBetter).toBe(true);
    expect(SWEEP_METRIC_CATALOG.settlingTimeS.extract({ settlingTimeS: null })).toBeNaN();
    expect(SWEEP_METRIC_CATALOG.settlingTimeS.extract({ settlingTimeS: Number.NaN })).toBeNaN();
    expect(SWEEP_METRIC_CATALOG.settlingTimeS.extract({ settlingTimeS: 0.72 })).toBe(0.72);

    const lossless = makeSweepResult('completed');
    lossless.cellOutcome[0] = 0;
    lossless.cellOutcome[1] = 1;
    lossless.cellOutcome[2] = 2;
    lossless.metrics[1]!.values[2] = Number.NaN;
    lossless.cellOutcome[3] = 3;
    lossless.metrics[1]!.values[3] = Number.NaN;
    lossless.cellOutcome[4] = 4;
    lossless.metrics[1]!.values[4] = Number.NaN;
    expect(validateSweepResult(lossless)).toBe(lossless);

    const bogusDepartedSettling = makeSweepResult('completed');
    bogusDepartedSettling.cellOutcome[4] = 4;
    bogusDepartedSettling.metrics[1]!.values[4] = 5.0;
    expect(() => validateSweepResult(bogusDepartedSettling)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    const pendingInCompleted = makeSweepResult('completed');
    pendingInCompleted.cellOutcome[0] = 255;
    expect(() => validateSweepResult(pendingInCompleted)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
  });
});
