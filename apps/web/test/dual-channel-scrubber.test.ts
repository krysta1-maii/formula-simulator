import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConstraintViolationV1, ParameterFeasibilitySliceV1, SubsystemId } from '@fs01/protocol';
import {
  computeFeasibilityBandSegments,
  extractConflictInfo,
  inferScrubberDecimals,
  snapScrubberValue,
  valueToPercent,
} from '../src/ui/components/NumericScrubber';
import {
  clearHighlightedParamPath,
  getParameterDisplayLabel,
  highlightedParamPath,
  jumpToParameterPath,
  resolveParameterNavigationTarget,
} from '../src/ui/components/param-metadata';

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(HERE, '../src/ui');

function readUi(relPath: string): string {
  return readFileSync(resolve(UI_DIR, relPath), 'utf8');
}

describe('Dual-Channel NumericScrubber feasibility math & conflict resolution', () => {
  afterEach(() => {
    clearHighlightedParamPath();
  });

  it('snaps, clamps, and maps values cleanly across ranges and steps', () => {
    expect(inferScrubberDecimals(10)).toBe(0);
    expect(inferScrubberDecimals(0.5)).toBe(1);
    expect(inferScrubberDecimals(0.05)).toBe(2);
    expect(inferScrubberDecimals(0.005)).toBe(3);

    expect(snapScrubberValue(1454.9, 500, 3600, 10, 0)).toBe(1450);
    expect(snapScrubberValue(4000, 500, 3600, 10, 0)).toBe(3600);
    expect(snapScrubberValue(-20, -12, 12, 0.5, 1)).toBe(-12);
    expect(snapScrubberValue(-0.0001, -12, 12, 0.5, 1)).toBe(0);

    expect(valueToPercent(500, 500, 3600)).toBe(0);
    expect(valueToPercent(3600, 500, 3600)).toBe(100);
    expect(valueToPercent(2050, 500, 3600)).toBeCloseTo(50, 5);
  });

  it('computes feasible intervals vs hatched forbidden complements accurately', () => {
    const empty = computeFeasibilityBandSegments(null, 0, 100);
    expect(empty.hasSlice).toBe(false);
    expect(empty.isDeepWater).toBe(false);
    expect(empty.feasibleSegments).toEqual([]);
    expect(empty.forbiddenSegments).toEqual([]);
    expect(empty.bestApproachPct).toBeNull();

    const partialSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [
        [20, 50],
        [70, 90],
      ],
      bestApproachValue: 35,
      minViolationMargin: 0,
    };
    const model = computeFeasibilityBandSegments(partialSlice, 0, 100);
    expect(model.hasSlice).toBe(true);
    expect(model.isDeepWater).toBe(false);
    expect(model.bestApproachPct).toBeNull();
    expect(model.feasibleSegments).toHaveLength(2);
    expect(model.feasibleSegments[0]).toMatchObject({ startPct: 20, widthPct: 30 });
    expect(model.feasibleSegments[1]).toMatchObject({ startPct: 70, widthPct: 20 });
    expect(model.forbiddenSegments).toHaveLength(3);
    expect(model.forbiddenSegments[0]).toMatchObject({ startPct: 0, widthPct: 20 });
    expect(model.forbiddenSegments[1]).toMatchObject({ startPct: 50, widthPct: 20 });
    expect(model.forbiddenSegments[2]).toMatchObject({ startPct: 90, widthPct: 10 });
  });

  it('activates deep-water relief approach marker at x_k* when intervals is empty', () => {
    const deepWaterSlice: ParameterFeasibilitySliceV1 = {
      path: 'boundary.targetLatG',
      intervals: [],
      bestApproachValue: 0.9,
      minViolationMargin: 0.42,
    };
    const model = computeFeasibilityBandSegments(deepWaterSlice, -4.5, 4.5);
    expect(model.hasSlice).toBe(true);
    expect(model.isDeepWater).toBe(true);
    expect(model.feasibleSegments).toEqual([]);
    expect(model.forbiddenSegments).toEqual([{ startPct: 0, widthPct: 100, lo: -4.5, hi: 4.5 }]);
    expect(model.bestApproachValue).toBeCloseTo(0.9, 6);
    expect(model.bestApproachPct).toBeCloseTo(60, 5);
  });

  it('extracts sibling conflicting parameter paths excluding the current path', () => {
    const violations: ConstraintViolationV1[] = [
      {
        id: 'trim_grip_limit',
        margin: 0.35,
        unit: 'G',
        message: '目标侧向加速度超出当前附着与下压力包络',
        involvedPaths: ['boundary.targetLatG', 'boundary.surfaceGrip', 'setup.aeroLevel'],
      },
      {
        id: 'front_static_bottoming',
        margin: 4.0,
        unit: 'mm',
        message: '前静载压穿底盘离地余量',
        involvedPaths: ['setup.rodLengthDeltaMmF', 'setup.torsionRateF'],
      },
    ];
    const slice: ParameterFeasibilitySliceV1 = {
      path: 'setup.aeroLevel',
      intervals: [],
      bestApproachValue: 100,
      minViolationMargin: 0.12,
    };

    const info = extractConflictInfo('setup.aeroLevel', slice, violations);
    expect(info.hasViolation).toBe(true);
    expect(info.relevantViolations).toHaveLength(1);
    expect(info.siblingPaths).toEqual(['boundary.targetLatG', 'boundary.surfaceGrip']);
  });

  it('resolves conflict jump targets across setup tabs, locked geometry, and boundary controls', () => {
    expect(getParameterDisplayLabel('setup.torsionRateF')).toBe('前扭杆刚度');
    expect(getParameterDisplayLabel('boundary.targetLatG')).toBe('目标侧向 G');
    expect(getParameterDisplayLabel('vehicle.frontSuspension.rodLength')).toBe('前悬机构几何');

    expect(resolveParameterNavigationTarget('setup.torsionRateF')).toMatchObject({
      benchMode: 'setup',
      subsystemId: 'frontTorsion',
      elementId: 'scrubber-torsionRateF',
      editable: true,
    });
    expect(resolveParameterNavigationTarget('vehicle.dryMass')).toMatchObject({
      benchMode: 'setup',
      subsystemId: 'massAndCg',
      elementId: 'scrubber-dryMass',
      editable: true,
    });
    expect(resolveParameterNavigationTarget('vehicle.frontSuspension.rodLength')).toMatchObject({
      benchMode: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      elementId: 'lockedSuspensionGeometryCard',
      editable: false,
    });
    expect(resolveParameterNavigationTarget('boundary.surfaceGrip')).toMatchObject({
      benchMode: 'excitation',
      subsystemId: null,
      elementId: 'condGripInput',
      editable: true,
    });

    const openedTabs: SubsystemId[] = [];
    const benchModes: Array<'setup' | 'excitation'> = [];
    const mockStore = {
      setLeftBenchMode: vi.fn((m: 'setup' | 'excitation') => {
        benchModes.push(m);
      }),
      setupTabs: {
        openTab: vi.fn((id: SubsystemId) => {
          openedTabs.push(id);
        }),
      },
    } as unknown as Parameters<typeof jumpToParameterPath>[0];

    jumpToParameterPath(mockStore, 'setup.aeroLevel');
    expect(benchModes).toEqual(['setup']);
    expect(openedTabs).toEqual(['aeroWings']);
    expect(highlightedParamPath()).toBe('setup.aeroLevel');

    jumpToParameterPath(mockStore, 'boundary.targetLatG');
    expect(benchModes).toEqual(['setup', 'excitation']);
    expect(highlightedParamPath()).toBe('boundary.targetLatG');
  });
});

describe('M5 Controls Slice Structural & Boundary Contracts', () => {
  it('enforces discrete pointerup commit and explicit numeric input in NumericScrubber and FanCurveEditor', () => {
    const scrubberSrc = readUi('components/NumericScrubber.tsx');
    expect(scrubberSrc).toContain('data-scrubber-track');
    expect(scrubberSrc).toContain('data-feasibility-band');
    expect(scrubberSrc).toContain('data-relief-marker');
    expect(scrubberSrc).toContain('data-jump-path');
    expect(scrubberSrc).toContain('class="scrubber-num-input"');
    const moveMatch = scrubberSrc.match(/const handleTrackPointerMove[\s\S]*?^\s*\};/m);
    expect(moveMatch).not.toBeNull();
    expect(moveMatch![0]).not.toContain('onChange');
    expect(moveMatch![0]).not.toContain('commitValue');

    const fanSrc = readUi('components/FanCurveEditor.tsx');
    const svgMoveMatch = fanSrc.match(/const handleSvgPointerMove[\s\S]*?^\s*\};/m);
    expect(svgMoveMatch).not.toBeNull();
    expect(svgMoveMatch![0]).not.toContain('exc.moveKeyframe');
    expect(fanSrc).not.toContain('tailDurationS');
    expect(fanSrc).not.toContain('excCurveDirtyBadge');
    expect(fanSrc).not.toContain('autoSolve');
    expect(fanSrc).not.toContain('solveNow');
  });

  it('removes all legacy v0.10.2 config, dirty banners, and cross-layer oscilloscope imports from controls slice', () => {
    const benchSrc = readUi('components/BottomLeftBench.tsx');
    for (const banned of [
      'tailDurationS',
      'benchDirtyBanner',
      'isDirty',
      'autoSolve',
      'solveNow',
      'SpecV3',
      'SetupV3',
      'ChassisPreset',
      'turnRadiusM',
      'ExcitationSpec',
      'activeParametricExcitation',
      'usePhysicsEpisode',
    ]) {
      expect(benchSrc, `BottomLeftBench should not contain ${banned}`).not.toContain(banned);
    }
    expect(benchSrc).toContain('alignedSetupPresetId');
    expect(benchSrc).toContain('alignedExcitationPresetId');
    expect(benchSrc).toContain('lockedSuspensionGeometryCard');
    expect(benchSrc).toContain('condZeroSpeedNormBadge');

    const formatSrc = readUi('components/format.ts');
    const sweepSrc = readUi('components/CarpetSweepWorkspace.tsx');
    const gfxSrc = readUi('components/GraphicsSettingsModal.tsx');
    const selfTestSrc = readUi('components/SelfTestModal.tsx');
    for (const [name, src] of [
      ['format.ts', formatSrc],
      ['CarpetSweepWorkspace.tsx', sweepSrc],
      ['GraphicsSettingsModal.tsx', gfxSrc],
      ['SelfTestModal.tsx', selfTestSrc],
    ] as const) {
      expect(src, `${name} must not import @fs01/oscilloscope`).not.toContain('@fs01/oscilloscope');
      expect(src, `${name} must not import @fs01/renderer`).not.toContain('@fs01/renderer');
    }
  });
});
