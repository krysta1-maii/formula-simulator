import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createDefaultPhysicsInputV1,
  encodeTelemetrySampleFlags,
  type PiecewiseCurveV1,
} from '@fs01/protocol';
import type { StorageLike } from '../src/domain/persistence/storage';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  applyWheelDispatch,
  computeExperimentFingerprint,
  computeVehicleKeySummary,
  deleteExcitationPreset,
  deleteVehiclePreset,
  diffModifiedSubsystems,
  exportExcitationPresetJson,
  exportVehiclePresetJson,
  extractDepartureFromTelemetryWords,
  formatTerminationLabel,
  importExcitationPresetJson,
  importVehiclePresetJson,
  invertPiecewiseCurve,
  isCornerEditableForDispatch,
  loadExcitationPresetLibrary,
  loadVehiclePresetLibrary,
  matchExcitationPresetId,
  matchVehiclePresetId,
  reconcileDepartureKeypoints,
  resetSubsystemToBaseline,
  resolveEditableCornerForDispatch,
  resolvePostSolveCursor,
  saveExcitationPreset,
  saveVehiclePreset,
} from '../src/domain/workstation';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

describe('v0.11.0 workstation domain helpers, preset library CRUD, and episode diagnostics', () => {
  it('supports vehicle & excitation preset CRUD, JSON round-trip, and exact field-by-field alignment', () => {
    const storage = new MemoryStorage();
    const vehLoaded = loadVehiclePresetLibrary(storage);
    expect(vehLoaded.presets).toHaveLength(BUILTIN_VEHICLE_PRESETS.length);

    const base = createDefaultPhysicsInputV1();
    expect(matchVehiclePresetId(base.vehicle, base.setup, vehLoaded.presets)).toBe(
      'builtin-standard-2026',
    );

    const customSetup = { ...base.setup, torsionRateF: 1995, brakeBias: 59.5 };
    expect(matchVehiclePresetId(base.vehicle, customSetup, vehLoaded.presets)).toBeNull();

    const saved = saveVehiclePreset(
      vehLoaded.presets,
      { name: 'Monaco Spec', vehicle: base.vehicle, setup: customSetup },
      storage,
    );
    expect(saved.result.persisted).toBe(true);
    expect(matchVehiclePresetId(base.vehicle, customSetup, saved.presets)).toBe(
      saved.result.preset.id,
    );

    const exportedJson = exportVehiclePresetJson(saved.result.preset);
    const reimported = importVehiclePresetJson(vehLoaded.presets, exportedJson, storage);
    expect(reimported.result.preset.setup.torsionRateF).toBe(1995);

    const delBuiltin = deleteVehiclePreset(saved.presets, 'builtin-standard-2026', storage);
    expect(delBuiltin.result.deleted).toBe(false);
    const delUser = deleteVehiclePreset(saved.presets, saved.result.preset.id, storage);
    expect(delUser.result.deleted).toBe(true);

    const excLoaded = loadExcitationPresetLibrary(storage);
    expect(excLoaded.presets).toHaveLength(BUILTIN_EXCITATION_PRESETS.length);
    const firstExc = BUILTIN_EXCITATION_PRESETS[0]!;
    expect(
      matchExcitationPresetId(firstExc.boundary, firstExc.excitation, excLoaded.presets),
    ).toBe(firstExc.id);

    const savedExc = saveExcitationPreset(
      excLoaded.presets,
      {
        name: 'Custom Brake',
        boundary: { ...firstExc.boundary, speedKph: 220 },
        excitation: firstExc.excitation,
      },
      storage,
    );
    expect(savedExc.result.persisted).toBe(true);
    const excJson = exportExcitationPresetJson(savedExc.result.preset);
    const excImp = importExcitationPresetJson(excLoaded.presets, excJson, storage);
    expect(excImp.result.preset.boundary.speedKph).toBe(220);
    expect(deleteExcitationPreset(savedExc.presets, savedExc.result.preset.id, storage).result.deleted).toBe(
      true,
    );
  });

  it('computes subsystem diffs, resets subsystems to baseline, and dispatches wheel curves cleanly', () => {
    const base = createDefaultPhysicsInputV1();
    const modified = {
      vehicle: base.vehicle,
      setup: { ...base.setup, torsionRateF: 2100, aeroLevel: 85 },
    };
    const mods = diffModifiedSubsystems(modified);
    expect(mods).toContain('frontTorsion');
    expect(mods).toContain('aeroWings');

    const summary = computeVehicleKeySummary(modified, null);
    expect(summary.activeModCount).toBe(2);

    const resetFront = resetSubsystemToBaseline('frontTorsion', modified);
    expect(resetFront.setup.torsionRateF).toBe(base.setup.torsionRateF);
    expect(resetFront.setup.aeroLevel).toBe(85);

    const curve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1, y: 20 },
      ],
      segments: [{ kind: 'bump', amplitude: 15 }],
      clampOutside: true,
    };
    const inv = invertPiecewiseCurve(curve, 0, [-100, 100]);
    expect(inv.keyframes[1]?.y).toBe(-20);
    expect(inv.segments[0]?.amplitude).toBe(-15);

    const anti = applyWheelDispatch(curve, 'antiPhase', 0, [-100, 100]);
    expect(anti[0]?.keyframes[1]?.y).toBe(20);
    expect(anti[1]?.keyframes[1]?.y).toBe(-20);

    expect(isCornerEditableForDispatch(0, 'left')).toBe(true);
    expect(isCornerEditableForDispatch(1, 'left')).toBe(false);
    expect(resolveEditableCornerForDispatch(1, 'left')).toBe(0);
    expect(resolveEditableCornerForDispatch(0, 'right')).toBe(1);
  });

  it('extracts departure diagnostics, formats termination labels, fingerprints experiments, and resolves post-solve cursor', () => {
    const words = new Float64Array(10 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < 10; i += 1) {
      const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      words[base + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
      words[base + TELEMETRY_SAMPLE_V6_OFFSETS.pos_x_m] = i * 0.5;
      if (i === 4) {
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.flags] = encodeTelemetrySampleFlags({
          departureKind: 'wheel_lockup',
          lockWheel: 'FL',
        });
      }
    }
    const diag = extractDepartureFromTelemetryWords(words, 10, 100);
    expect(diag.kind).toBe('wheel_lockup');
    expect(diag.wheel).toBe('FL');
    expect(diag.triggerTimeS).toBeCloseTo(0.04, 6);

    const flags = reconcileDepartureKeypoints([], diag, 10, 100);
    expect(flags).toHaveLength(1);
    expect(flags[0]?.kind).toBe('departure');
    expect(flags[0]?.sampleIndex).toBe(4);

    expect(formatTerminationLabel('settled', 0.42)).toContain('0.42s');
    expect(formatTerminationLabel('departed_cutoff', null)).toBe('失控终止');
    expect(formatTerminationLabel('unsettled_tail_cap', null)).toContain('未收敛');

    const input = createDefaultPhysicsInputV1();
    const fp = computeExperimentFingerprint({
      tracks: [{ id: 'primary', label: 'A', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: null,
      stepHz: 500,
      seed: 0,
    });
    expect(fp.length).toBeGreaterThan(20);

    const collapsed = resolvePostSolveCursor({
      episodeMode: 'steady_trim',
      sampleCount: 1,
      sampleHz: 100,
      totalDurationS: 0,
      prevMode: 'playing',
      prevCursorTimeS: 1.2,
      loop: false,
      resetCursor: false,
    });
    expect(collapsed).toEqual({ cursorTimeS: 0, cursorSampleIndex: 0, mode: 'paused' });

    const preserved = resolvePostSolveCursor({
      episodeMode: 'dynamic',
      sampleCount: 101,
      sampleHz: 100,
      totalDurationS: 1.0,
      prevMode: 'paused',
      prevCursorTimeS: 2.5,
      loop: false,
      resetCursor: false,
    });
    expect(preserved).toEqual({ cursorTimeS: 1.0, cursorSampleIndex: 100, mode: 'paused' });
  });
});
