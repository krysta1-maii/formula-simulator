import { describe, expect, it } from 'vitest';
import type { SweepAxis, SweepResultV1 } from '../src/backend';
import {
  resolveSweepAxis, resolveSweepAxisValues, sweepAxisValues, validateSweepCell, validateSweepResult,
} from '../src';
import { makeSweepResult } from './fixtures';

function markNaNCell(result: SweepResultV1, cellIndex: number, status: number): void {
  result.cellStatus[cellIndex] = status;
  for (const metric of result.metrics) metric.values[cellIndex] = Number.NaN;
  const trim = result.cellTrim[cellIndex]!;
  trim.achievedLatG = Number.NaN;
  trim.maxLatG = Number.NaN;
}

describe('unified SweepAxis values', () => {
  it('matches Rust interpolation and assigns exact decimal endpoints', () => {
    const axis: SweepAxis = {
      path: 'setup.wheelRateF', start: 50.1, end: 114.2, count: 16,
    };
    const values = resolveSweepAxisValues(axis);
    expect(values).toHaveLength(16);
    expect(values[0]).toBe(50.1);
    expect(values[15]).toBe(114.2);
    for (let index = 1; index < 15; index += 1) {
      expect(values[index]).toBe(axis.start + (axis.end - axis.start) * index / 15);
    }
    expect(sweepAxisValues(axis)).toEqual(values);
    expect(resolveSweepAxis(axis)).toEqual({ ...axis, values });
  });

  it('rejects invalid counts, paths, non-finite endpoints and out-of-range values', () => {
    const axis: SweepAxis = { path: 'setup.wheelRateF', start: 50.1, end: 114.2, count: 16 };
    for (const invalid of [
      { ...axis, count: 15 }, { ...axis, count: 49 }, { ...axis, count: 16.5 },
      { ...axis, start: 49.9 }, { ...axis, end: 320.1 },
      { ...axis, start: Number.NaN }, { ...axis, end: Number.POSITIVE_INFINITY },
      { ...axis, path: 'setup.tireCompound' }, { ...axis, path: '__proto__' },
    ]) {
      expect(() => resolveSweepAxisValues(invalid as SweepAxis)).toThrowError(
        expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
    }
  });
});

describe('sweep NaN validation at event and outbound result boundaries', () => {
  it('accepts NaN metric and trim fields for trim/numerics failure cells', () => {
    const result = makeSweepResult('completed');
    markNaNCell(result, 0, 2);
    markNaNCell(result, 1, 1);
    expect(validateSweepResult(result, 'request-1')).toBe(result);
    expect(validateSweepCell({
      runId: result.runId, cellIndex: 0, metrics: [Number.NaN], status: 2,
    })).toMatchObject({ status: 2 });
  });

  it('accepts NaN for cancelled pending cells in events and results', () => {
    const result = makeSweepResult('cancelled');
    for (let index = 0; index < result.cellStatus.length; index += 1) {
      markNaNCell(result, index, 3);
    }
    expect(validateSweepResult(result, 'request-1')).toBe(result);
    expect(validateSweepCell({
      runId: result.runId, cellIndex: 255, metrics: [Number.NaN], status: 3,
    })).toMatchObject({ cellIndex: 255 });
  });

  it('rejects NaN in successful cells and Infinity even in failed cells', () => {
    const badMetric = makeSweepResult('completed');
    badMetric.metrics[0]!.values[0] = Number.NaN;
    expect(() => validateSweepResult(badMetric, 'request-1')).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    const badTrim = makeSweepResult('completed');
    badTrim.cellTrim[0]!.maxLatG = Number.NaN;
    expect(() => validateSweepResult(badTrim, 'request-1')).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => validateSweepCell({
      runId: 'sweep-1', cellIndex: 0, metrics: [Number.NaN], status: 0,
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    const infinity = makeSweepResult('failed');
    markNaNCell(infinity, 0, 2);
    infinity.metrics[0]!.values[0] = Number.POSITIVE_INFINITY;
    expect(() => validateSweepResult(infinity, 'request-1')).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });
});
