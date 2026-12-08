import { describe, expect, it } from 'vitest';
import type { SweepAxis, SweepResult } from '../src/backend';
import {
  NUMERIC_SETUP_PATHS,
  SETUP_V1_FIELDS,
  SWEEP_MAX_AXIS_COUNT,
  SWEEP_MIN_AXIS_COUNT,
  isNumericSetupPath,
  resolveSweepAxis,
  resolveSweepAxisValues,
  sweepAxisValues,
  validateSweepCell,
  validateSweepResult,
} from '../src';
import { makeSweepResult } from './fixtures';

function markNaNCell(result: SweepResult, cellIndex: number, status: number): void {
  result.cellStatus[cellIndex] = status;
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
    expect(sweepAxisValues(axis)).toEqual(values);
    expect(resolveSweepAxis(axis)).toEqual({ ...axis, values });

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
    expect(validateSweepCell({
      runId: result.runId, cellIndex: 0, metrics: [Number.NaN, Number.NaN], status: 1,
    })).toMatchObject({ status: 1 });
  });

  it('accepts NaN for cancelled pending cells in events and results', () => {
    const result = makeSweepResult('cancelled');
    for (let index = 0; index < result.cellStatus.length; index += 1) {
      markNaNCell(result, index, 3);
    }
    expect(validateSweepResult(result)).toBe(result);
    expect(validateSweepCell({
      runId: result.runId, cellIndex: 255, metrics: [Number.NaN, Number.NaN], status: 3,
    })).toMatchObject({ cellIndex: 255 });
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
    expect(() => validateSweepCell({
      runId: 'sweep-1', cellIndex: 0, metrics: [Number.NaN], status: 0,
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    const infinity = makeSweepResult('failed');
    markNaNCell(infinity, 0, 2);
    infinity.metrics[0]!.values[0] = Number.POSITIVE_INFINITY;
    expect(() => validateSweepResult(infinity)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
  });
});
