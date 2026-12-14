import { describe, expect, it, vi } from 'vitest';
import {
  NUMERIC_SETUP_PATHS,
  ProtocolException,
  createDefaultPhysicsInputV1,
  validateExcitationFunctions,
  type SetupV1,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import { PRODUCT_ENVELOPE_B } from '../src/domain/machines/envelope';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
import {
  ALL_SWEEP_METRICS,
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_BY_ID,
  SWEEP_MANEUVER_PRESETS,
  SWEEP_METRIC_CATALOG,
  clampAxisRange,
  computeDefaultAxisRange,
} from '../src/domain/sweep/catalog';
import {
  createSweepController,
  type SweepControllerHost,
} from '../src/domain/sweep/controller';

function makeMockSweepResult(req: SweepRequest): SweepResult {
  const nx = req.axes[0].count;
  const ny = req.axes[1].count;
  const total = nx * ny;
  const xValues = Array.from(
    { length: nx },
    (_, i) => req.axes[0].start + ((req.axes[0].end - req.axes[0].start) * i) / (nx - 1),
  );
  const yValues = Array.from(
    { length: ny },
    (_, i) => req.axes[1].start + ((req.axes[1].end - req.axes[1].start) * i) / (ny - 1),
  );
  return {
    runId: req.runId,
    status: 'completed',
    axes: [
      { ...req.axes[0], values: xValues },
      { ...req.axes[1], values: yValues },
    ],
    metrics: req.metrics.map((metric, mIdx) => {
      const values = new Float64Array(total);
      for (let i = 0; i < total; i += 1) {
        values[i] = (mIdx + 1) * 10 + i * 0.1;
      }
      return { metric, values };
    }),
    cellStatus: new Uint16Array(total),
    cellOutcome: new Uint8Array(total),
    cellTrim: Array.from({ length: total }, () => ({
      achievedLatG: 0,
      maxLatG: 2.5,
      limitAxle: null,
    })),
    inputHash: 'a'.repeat(64),
    sweepRequestHash: 'b'.repeat(64),
    stepHz: req.stepHz,
    seed: req.seed,
    completedCount: total,
    error: null,
  };
}

describe('v0.11.0 Dual-Parameter Setup Carpet Sweep Catalog & Controller', () => {
  it('exposes all 21 legal SetupV1 numeric axes, all 12 metrics including settlingTimeS, and L1-valid maneuver presets', () => {
    expect(SWEEP_AXIS_CATALOG).toHaveLength(21);
    const actualPaths = SWEEP_AXIS_CATALOG.map((a) => a.path).sort();
    const expectedPaths = [...NUMERIC_SETUP_PATHS].sort();
    expect(actualPaths).toEqual(expectedPaths);

    expect(ALL_SWEEP_METRICS).toHaveLength(14);
    expect(ALL_SWEEP_METRICS).toContain('settlingTimeS');
    expect(ALL_SWEEP_METRICS).toContain('trimLatGAbs');
    expect(ALL_SWEEP_METRICS).toContain('peakSteerCorrectionDeg');
    expect(ALL_SWEEP_METRICS).toContain('peakLateralDriftM');
    expect(ALL_SWEEP_METRICS).not.toContain('maxLatG' as unknown as string);
    expect(SWEEP_METRIC_CATALOG.trimLatGAbs.label).toBe('配平侧向 G 幅值');
    expect(SWEEP_METRIC_CATALOG.peakSteerCorrectionDeg.label).toBe('峰值救车修正舵角');
    expect(SWEEP_METRIC_CATALOG.peakLateralDriftM.label).toBe('峰值横向漂移');
    expect(Object.keys(SWEEP_METRIC_CATALOG).sort()).toEqual([...ALL_SWEEP_METRICS].sort());

    for (const preset of SWEEP_GRID_PRESETS) {
      expect(preset.nx).toBeGreaterThanOrEqual(16);
      expect(preset.ny).toBeGreaterThanOrEqual(16);
    }

    for (const preset of SWEEP_MANEUVER_PRESETS) {
      const scenario = preset.buildScenario();
      if (scenario.excitation !== null) {
        expect(() => validateExcitationFunctions(scenario.excitation)).not.toThrow();
      }
    }

    for (const axis of SWEEP_AXIS_CATALOG) {
      const [lo, hi] = clampAxisRange(axis.path, -999999, 999999);
      const [min, max] = PRODUCT_ENVELOPE_B.setup[axis.key];
      expect(lo).toBeGreaterThanOrEqual(min);
      expect(hi).toBeLessThanOrEqual(max);
      expect(hi).toBeGreaterThan(lo);
    }
  });

  it('runs native sweep, swaps distinct axes, applies cell setup patch cleanly, and marks stale on config change', async () => {
    const appliedPatches: Partial<SetupV1>[] = [];
    const baseInput = createDefaultPhysicsInputV1();

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req, sink) => {
        const res = makeMockSweepResult(req);
        sink?.onCell({ runId: req.runId, cellIndex: 0, metrics: req.metrics.map(() => 10), status: 0 });
        sink?.onProgress({
          runId: req.runId,
          completedCount: res.completedCount,
          total: res.completedCount,
          lastCellIndex: res.completedCount - 1,
        });
        return res;
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => {
        throw new ProtocolException('E_UNSUPPORTED', 'Parquet export requires desktop host');
      }),
      dispose: vi.fn(async () => {}),
    };

    const host: SweepControllerHost = {
      getPhysicsInput: () => baseInput,
      applySetupPatch: (patch) => {
        appliedPatches.push(patch);
      },
      showToast: vi.fn(),
    };

    const ctrl = createSweepController(host, {
      nativeSweepRunnerFactory: () => nativeRunner,
    });

    expect(ctrl.xAxisPath()).toBe('setup.torsionRateF');
    expect(ctrl.yAxisPath()).toBe('setup.torsionRateR');

    ctrl.setXAxis('setup.torsionRateR');
    expect(ctrl.xAxisPath()).toBe('setup.torsionRateR');
    expect(ctrl.yAxisPath()).toBe('setup.torsionRateF');

    const [dLo, dHi] = computeDefaultAxisRange('setup.torsionRateF', baseInput.setup);
    expect(dHi).toBeGreaterThan(dLo);

    ctrl.setXAxis('setup.torsionRateF');
    ctrl.setYAxis('setup.torsionRateR');
    ctrl.setXRange(1000, 2000);
    ctrl.setYRange(1200, 2200);
    ctrl.setGridSize('16x16');
    ctrl.setMetric('settlingTimeS');

    const result = await ctrl.startSweep();
    expect(result?.status).toBe('completed');
    expect(ctrl.status()).toBe('completed');
    expect(ctrl.completedCells()).toBe(256);
    expect(ctrl.stale()).toBe(false);

    const cell = ctrl.getCellInfo(3, 5);
    expect(cell).not.toBeNull();
    expect(cell?.status).toBe('ok');

    const applied = await ctrl.applyCell(3, 5);
    expect(applied).not.toBeNull();
    expect(appliedPatches).toHaveLength(1);
    expect(appliedPatches[0]?.torsionRateF).toBe(applied?.xValue);
    expect(appliedPatches[0]?.torsionRateR).toBe(applied?.yValue);

    ctrl.markConfigChanged();
    expect(ctrl.stale()).toBe(true);

    const unsupportedPq = await ctrl.exportParquet();
    expect(unsupportedPq).toEqual({ saved: false, path: null, byteLength: 0 });
    expect(host.showToast).toHaveBeenCalledWith(
      expect.stringContaining('Parquet 导出失败'),
      3200,
    );
    await ctrl.dispose();
  });

  it('delegates native sweep and Parquet export when NativeSweepRunner is injected', async () => {
    const baseInput = createDefaultPhysicsInputV1();
    const exportParquetSpy = vi.fn(async () => ({
      saved: true,
      path: '/tmp/sweep.parquet',
      byteLength: 4096,
    }));
    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req) => makeMockSweepResult(req)),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: exportParquetSpy,
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => baseInput,
        applySetupPatch: () => {},
        showToast: vi.fn(),
      },
      { nativeSweepRunner: nativeRunner },
    );

    const res = await ctrl.startSweep();
    expect(res?.status).toBe('completed');
    const pq = await ctrl.exportParquet('sweep.parquet');
    expect(pq.saved).toBe(true);
    expect(exportParquetSpy).toHaveBeenCalledTimes(1);
    await ctrl.dispose();
  });

  it('PR-5: keeps benchmark6s, aeroHeavyBrake, and launch catalog copy aligned with real physics excitations', () => {
    const benchmark = SWEEP_MANEUVER_BY_ID.benchmark6s;
    const benchmarkScenario = benchmark.buildScenario();
    expect(benchmarkScenario.excitation?.span).toBe(3.0);
    expect(benchmark.description).toContain('3.0s');
    expect(benchmark.description).not.toContain('6 秒');

    const aeroBrake = SWEEP_MANEUVER_BY_ID.aeroHeavyBrake;
    const aeroBrakeScenario = aeroBrake.buildScenario();
    expect(aeroBrakeScenario.boundaryOverride?.speedKph).toBe(300);
    expect(aeroBrake.description).toContain('38.5%');
    expect(aeroBrake.description).not.toContain('300→80');

    const launch = SWEEP_MANEUVER_BY_ID.launch;
    const launchScenario = launch.buildScenario();
    expect(launchScenario.boundaryOverride?.speedKph).toBe(0);
    expect(launch.description).toContain('64%');
    expect(launch.description).not.toContain('全油门');
  });

  it('PR-6 C1/C2: exposes lossless SweepCellOutcome breakdown and excludes departed/unsettled modalHammer cells from settlingTimeS stats', async () => {
    const baseInput = createDefaultPhysicsInputV1();
    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req, sink) => {
        const res = makeMockSweepResult(req);
        const total = req.axes[0].count * req.axes[1].count;
        const cellStatus = new Uint16Array(total);
        const cellOutcome = new Uint8Array(total);
        cellStatus[0] = 0;
        cellOutcome[0] = 4;
        cellStatus[1] = 0;
        cellOutcome[1] = 2;
        cellStatus[2] = 0;
        cellOutcome[2] = 3;
        cellStatus[3] = 1;
        cellOutcome[3] = 5;
        cellStatus[4] = 4;
        cellOutcome[4] = 6;
        cellStatus[5] = 2;
        cellOutcome[5] = 7;
        cellOutcome[6] = 1;

        for (const series of res.metrics) {
          for (let i = 0; i < total; i += 1) {
            if (cellStatus[i] !== 0) {
              series.values[i] = Number.NaN;
            } else if (series.metric === 'settlingTimeS') {
              series.values[i] = cellOutcome[i] === 0 || cellOutcome[i] === 1
                ? 0.45 + (i - 6) * 0.005
                : Number.NaN;
            } else if (series.metric === 'peakSteerCorrectionDeg') {
              series.values[i] = i === 0 ? 12.5 : 1.2 + i * 0.01;
            } else if (series.metric === 'peakLateralDriftM') {
              series.values[i] = i === 0 ? 1.85 : 0.05 + i * 0.002;
            } else if (series.metric === 'trimLatGAbs') {
              series.values[i] = 1.4;
            }
          }
        }

        sink?.onCell({
          runId: req.runId,
          cellIndex: 0,
          metrics: res.metrics.map((m) => m.values[0]!),
          status: 0,
          outcome: 4,
        });
        sink?.onProgress({
          runId: req.runId,
          completedCount: total,
          total,
          lastCellIndex: total - 1,
        });
        return {
          ...res,
          cellStatus,
          cellOutcome,
        };
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => baseInput,
        applySetupPatch: () => true,
        showToast: vi.fn(),
      },
      { nativeSweepRunner: nativeRunner },
    );

    ctrl.setManeuver('modalHammer');
    ctrl.setGridSize('16x16');
    ctrl.setMetric('settlingTimeS');
    const result = await ctrl.startSweep();
    expect(result?.status).toBe('completed');

    const summary = ctrl.outcomeSummary();
    expect(summary).not.toBeNull();
    expect(summary!.totalCount).toBe(256);
    expect(summary!.convergedCount).toBe(250);
    expect(summary!.stoppedAndSettledCount).toBe(1);
    expect(summary!.departedCount).toBe(1);
    expect(summary!.unsettledCount).toBe(2);
    expect(summary!.unsettledTailCapCount).toBe(1);
    expect(summary!.globalTimeCapCount).toBe(1);
    expect(summary!.trimUnreachableCount).toBe(1);
    expect(summary!.plantInfeasibleCount).toBe(1);
    expect(summary!.numericsDivergedCount).toBe(1);
    expect(summary!.departedRate).toBeCloseTo(1 / 256, 12);
    expect(summary!.unsettledRate).toBeCloseTo(2 / 256, 12);
    expect(summary!.metricValidCount).toBe(250);
    expect(summary!.bestCell).not.toBeNull();
    expect(summary!.bestCell!.cellIndex).toBe(6);
    expect(summary!.bestCell!.outcome).toBe('stopped_and_settled');
    expect(summary!.bestCell!.value).toBeCloseTo(0.45, 9);

    const departedCell = ctrl.getCellInfo(0, 0);
    expect(departedCell?.outcome).toBe('departed_cutoff');
    expect(departedCell?.metrics.settlingTimeS).toBeNull();
    expect(Number.isNaN(departedCell?.value ?? 0)).toBe(true);

    const unsettledCell = ctrl.getCellInfo(0, 1);
    expect(unsettledCell?.outcome).toBe('unsettled_tail_cap');
    expect(unsettledCell?.metrics.settlingTimeS).toBeNull();
    expect(Number.isNaN(unsettledCell?.value ?? 0)).toBe(true);

    ctrl.setMetric('peakSteerCorrectionDeg');
    expect(ctrl.getCellInfo(0, 0)?.value).toBe(12.5);
    expect(ctrl.outcomeSummary()?.metricValidCount).toBe(253);

    ctrl.setMetric('peakLateralDriftM');
    expect(ctrl.getCellInfo(0, 0)?.value).toBe(1.85);

    ctrl.setMetric('trimLatGAbs');
    expect(ctrl.getCellInfo(0, 0)?.value).toBe(1.4);

    const departedHover = ctrl.getCellInfo(0, 0);
    expect(departedHover).not.toBeNull();
    ctrl.setHoverCell(departedHover);
    expect(ctrl.hoverCell()?.value).toBe(1.4);

    ctrl.setMetric('peakSteerCorrectionDeg');
    expect(ctrl.hoverCell()?.ix).toBe(0);
    expect(ctrl.hoverCell()?.iy).toBe(0);
    expect(ctrl.hoverCell()?.value).toBe(12.5);

    ctrl.setMetric('peakLateralDriftM');
    expect(ctrl.hoverCell()?.value).toBe(1.85);

    ctrl.setMetric('settlingTimeS');
    expect(Number.isNaN(ctrl.hoverCell()?.value ?? 0)).toBe(true);

    const settledHover = ctrl.getCellInfo(0, 6);
    expect(settledHover).not.toBeNull();
    ctrl.setHoverCell(settledHover);
    expect(ctrl.hoverCell()?.value).toBeCloseTo(0.45, 9);

    ctrl.setMetric('trimLatGAbs');
    expect(ctrl.hoverCell()?.ix).toBe(0);
    expect(ctrl.hoverCell()?.iy).toBe(6);
    expect(ctrl.hoverCell()?.value).toBe(1.4);

    await ctrl.dispose();
  });
});
