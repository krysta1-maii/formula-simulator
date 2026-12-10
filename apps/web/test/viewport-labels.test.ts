import { describe, expect, it, vi } from 'vitest';
import type { SubsystemId } from '@fs01/protocol';
import {
  clearHighlightedParamPath,
  getParameterDisplayLabel,
  jumpToParameterPath,
  resolveParameterNavigationTarget,
} from '../src/ui/components/param-metadata';
import {
  collectAllViolationJumpTargets,
  formatViolationUnit,
  resolvePathToJumpTarget,
  resolveViolationJumpTargets,
} from '../src/ui/components/viewport-labels';

describe('v0.11.0 feasibility violation path to subsystem jump mapping', () => {
  it('resolves setup, vehicle, boundary, and excitation paths cleanly', () => {
    const frontTorsion = resolvePathToJumpTarget('setup.torsionRateF');
    expect(frontTorsion?.kind).toBe('setup');
    expect(frontTorsion?.subsystemId).toBe('frontTorsion');
    expect(frontTorsion?.label).toBe('前扭杆');

    const cg = resolvePathToJumpTarget('vehicle.dryMass');
    expect(cg?.kind).toBe('setup');
    expect(cg?.subsystemId).toBe('massAndCg');

    const latG = resolvePathToJumpTarget('boundary.targetLatG');
    expect(latG?.kind).toBe('boundary');
    expect(latG?.subsystemId).toBeNull();
    expect(latG?.label).toBe('目标侧向 G');

    const exc = resolvePathToJumpTarget('excitation.road');
    expect(exc?.kind).toBe('excitation');
    expect(resolvePathToJumpTarget('unknown.path')).toBeNull();
  });

  it('resolves excitation.* paths in resolveParameterNavigationTarget and jumpToParameterPath (WB-P2-23)', () => {
    expect(resolveParameterNavigationTarget('excitation.road')).toMatchObject({
      path: 'excitation.road',
      benchMode: 'excitation',
      subsystemId: null,
      editable: true,
      shortLabel: '路面高程激励',
    });
    expect(resolveParameterNavigationTarget('excitation.grip.corners')).toMatchObject({
      path: 'excitation.grip.corners',
      benchMode: 'excitation',
      subsystemId: null,
      editable: true,
      shortLabel: '路面附着激励',
    });
    expect(resolveParameterNavigationTarget('excitation.aero.clScale')).toMatchObject({
      benchMode: 'excitation',
      editable: true,
      shortLabel: '气动扰动激励',
    });
    expect(resolveParameterNavigationTarget('excitation.driver.steerDeg')).toMatchObject({
      benchMode: 'excitation',
      editable: true,
      shortLabel: '车手操控激励',
    });
    expect(resolveParameterNavigationTarget('excitation.span')).toMatchObject({
      benchMode: 'excitation',
      editable: true,
      shortLabel: '激励跨度',
    });
    expect(getParameterDisplayLabel('excitation.domain')).toBe('激励域');

    const benchModes: Array<'setup' | 'excitation'> = [];
    const activatedDims: Array<string | null> = [];
    const mockStore = {
      setLeftBenchMode: vi.fn((mode: 'setup' | 'excitation') => {
        benchModes.push(mode);
      }),
      setupTabs: {
        openTab: vi.fn((_id: SubsystemId) => {}),
      },
      excitationTabs: {
        openTabs: () => ['road', 'driver'] as const,
        activateDimension: vi.fn((dim: string | null) => {
          activatedDims.push(dim);
        }),
      },
    } as unknown as Parameters<typeof jumpToParameterPath>[0];

    const target = jumpToParameterPath(mockStore, 'excitation.driver.steerDeg');
    expect(target.benchMode).toBe('excitation');
    expect(benchModes).toEqual(['excitation']);
    expect(activatedDims).toEqual(['driver']);
    clearHighlightedParamPath();
  });

  it('formats friction_spragging and dimensionless violation units in Chinese (WB-P2-21)', () => {
    expect(formatViolationUnit('ratio', 'vehicle.frontSuspension.friction_spragging')).toBe('无量纲裕度');
    expect(formatViolationUnit('ratio', 'vehicle.rearSuspension.friction_spragging')).toBe('无量纲裕度');
    expect(formatViolationUnit('ratio', 'vehicle.frontSuspension.travel_motion_ratio')).toBe('无量纲比');
    expect(formatViolationUnit('mu')).toBe('μ');
    expect(formatViolationUnit('det')).toBe('行列式');
    expect(formatViolationUnit('mm')).toBe('mm');
    expect(formatViolationUnit('G')).toBe('G');
  });

  it('deduplicates jump targets within a violation and across multiple violations', () => {
    const violations = [
      {
        id: 'v1',
        margin: -5.2,
        unit: 'mm',
        message: '静平衡压穿限位',
        involvedPaths: ['setup.rodLengthDeltaMmF', 'setup.bumpStopGapF', 'setup.torsionRateF'],
      },
      {
        id: 'v2',
        margin: -0.4,
        unit: 'G',
        message: '稳态侧向附着不足',
        involvedPaths: ['setup.torsionRateF', 'boundary.targetLatG'],
      },
    ];

    const v1Targets = resolveViolationJumpTargets(violations[0]!);
    expect(v1Targets.map((t) => t.key)).toEqual(['setup:rideAndBumpStop', 'setup:frontTorsion']);

    const allTargets = collectAllViolationJumpTargets(violations);
    expect(allTargets.map((t) => t.key)).toEqual([
      'setup:rideAndBumpStop',
      'setup:frontTorsion',
      'boundary:boundary.targetLatG',
    ]);
  });
});
