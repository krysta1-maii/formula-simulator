import { describe, expect, it } from 'vitest';
import {
  CURVE_SEGMENT_KINDS,
  DEFAULT_DEPARTURE_DIAGNOSIS,
  DEFAULT_GRAPHICS_SETTINGS,
  DEPARTURE_CODE_TO_KIND,
  DEPARTURE_KINDS,
  DEPARTURE_KIND_TO_CODE,
  EXCITATION_DOMAINS,
  FIELD_PATH_TO_SUBSYSTEM,
  GRAPHICS_SETTINGS_FIELDS,
  GRAPHICS_SETTINGS_PRESETS,
  SETUP_V3_FIELDS,
  SPEC_V3_FIELDS,
  SUBSYSTEM_IDS,
  SUBSYSTEM_METADATA_LIST,
  SUBSYSTEM_REGISTRY,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V5_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V5_LAYOUT,
  TELEMETRY_SAMPLE_V5_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V6_FIELDS,
  TELEMETRY_SAMPLE_V6_LAYOUT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  TelemetrySampleRing,
  createEmptyExcitationProgram,
  createLinearPiecewiseCurve,
  createNoDepartureDiagnosis,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  detectGraphicsPresetTier,
  encodeTelemetrySampleFlags,
  getSubsystemForField,
  isDepartureKind,
  isSubsystemId,
  resolveGraphicsSettings,
  validateDepartureDiagnosis,
  validateExcitationProgram,
  validateGraphicsSettings,
  validateInput,
  validateInputPatch,
  validatePiecewiseCurve,
  validateReplaySeriesData,
  validateTelemetrySamplesPayload,
  type DepartureDiagnosisV1,
  type ExcitationProgramV1,
  type GraphicsSettingsV1,
  type PiecewiseCurveV1,
  type SubsystemFieldPath,
} from '../src';
import { HASH_A, HASH_B, makeConfig, makeReplaySeriesData } from './fixtures';

describe('v0.9.0 (v6 backward-compatible extension) protocol freeze', () => {
  describe('11-subsystem registry over 100% of SpecV3 + SetupV3', () => {
    it('partitions every SpecV3 and SetupV3 field cleanly without gaps or duplicates', () => {
      expect(SUBSYSTEM_IDS).toHaveLength(11);
      expect(SUBSYSTEM_METADATA_LIST).toHaveLength(11);

      const seenSpec: string[] = [];
      const seenSetup: string[] = [];
      const seenCodes = new Set<string>();

      for (const id of SUBSYSTEM_IDS) {
        expect(isSubsystemId(id)).toBe(true);
        const meta = SUBSYSTEM_REGISTRY[id];
        expect(meta.id).toBe(id);
        expect(seenCodes.has(meta.code)).toBe(false);
        seenCodes.add(meta.code);
        expect(meta.fieldPaths.length).toBe(meta.specFields.length + meta.setupFields.length);
        expect(meta.fieldPaths.length).toBeGreaterThan(0);

        for (const f of meta.specFields) {
          seenSpec.push(f);
          expect(getSubsystemForField(`spec.${f}`)).toBe(id);
        }
        for (const f of meta.setupFields) {
          seenSetup.push(f);
          expect(getSubsystemForField(`setup.${f}`)).toBe(id);
        }
      }

      expect(new Set(seenSpec).size).toBe(seenSpec.length);
      expect(new Set(seenSetup).size).toBe(seenSetup.length);
      expect([...seenSpec].sort()).toEqual([...SPEC_V3_FIELDS].sort());
      expect([...seenSetup].sort()).toEqual([...SETUP_V3_FIELDS].sort());
      expect(Object.keys(FIELD_PATH_TO_SUBSYSTEM)).toHaveLength(
        SPEC_V3_FIELDS.length + SETUP_V3_FIELDS.length,
      );

      for (const f of SPEC_V3_FIELDS) {
        expect(FIELD_PATH_TO_SUBSYSTEM[`spec.${f}` as SubsystemFieldPath]).toBeTruthy();
      }
      for (const f of SETUP_V3_FIELDS) {
        expect(FIELD_PATH_TO_SUBSYSTEM[`setup.${f}` as SubsystemFieldPath]).toBeTruthy();
      }
      expect(isSubsystemId('unknownSubsystem')).toBe(false);
      expect(isSubsystemId(null)).toBe(false);
    });
  });

  describe('PiecewiseCurveV1 and ExcitationProgramV1', () => {
    it('supports all 5 waveforms, both domains, and 4 stackable channels with full validation', () => {
      expect(CURVE_SEGMENT_KINDS).toEqual(['smooth', 'linear', 'bump', 'sawtooth', 'chirp']);
      expect(EXCITATION_DOMAINS).toEqual(['distance_x', 'time_t']);

      const multiSegCurve: PiecewiseCurveV1 = {
        keyframes: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 15, y: 25 },
          { x: 25, y: 10 },
          { x: 40, y: 0 },
          { x: 60, y: 0 },
        ],
        segments: [
          { kind: 'linear' },
          { kind: 'smooth' },
          { kind: 'bump', amplitude: 15 },
          { kind: 'sawtooth', amplitude: 10, cycles: 5 },
          { kind: 'chirp', amplitude: 8, freqStart: 1, freqEnd: 15 },
        ],
        clampOutside: true,
      };
      expect(validatePiecewiseCurve(multiSegCurve, 'road', [-100, 100])).toBe(multiSegCurve);

      const program: ExcitationProgramV1 = {
        version: 1,
        domain: 'distance_x',
        startTime: 0,
        span: 120,
        tailDurationS: 0.6,
        road: {
          dispatchMode: 'left',
          corners: [multiSegCurve, null, multiSegCurve, null],
        },
        grip: {
          dispatchMode: 'right',
          corners: [
            null,
            createLinearPiecewiseCurve(10, 1.0, 35, 0.35, 'smooth'),
            null,
            createLinearPiecewiseCurve(10, 1.0, 35, 0.35, 'smooth'),
          ],
        },
        aero: {
          clScale: createLinearPiecewiseCurve(20, 1.0, 50, 0.65, 'smooth'),
          copDeltaPct: createLinearPiecewiseCurve(20, 0, 50, -5, 'linear'),
        },
        driver: {
          steerDeg: createLinearPiecewiseCurve(0, 0, 60, 6, 'smooth'),
          throttle: createLinearPiecewiseCurve(0, 0.4, 20, 0, 'linear'),
          brake: createLinearPiecewiseCurve(20, 0, 50, 0.9, 'smooth'),
        },
      };

      expect(validateExcitationProgram(program)).toBe(program);

      const empty = createEmptyExcitationProgram('time_t', 4);
      expect(validateExcitationProgram(empty)).toBe(empty);

      // Wired onto InputV3 and InputPatch while remaining backward-compatible with v0.8.0 inputs
      const v5Input = makeConfig().input;
      expect(validateInput(v5Input)).toBe(v5Input);
      expect(validateInput({ ...v5Input, program: null })).toBeTruthy();
      expect(validateInput({ ...v5Input, program })).toBeTruthy();

      expect(validateInputPatch({ program: null })).toEqual({ program: null });
      expect(validateInputPatch({ program })).toEqual({ program });
    });

    it('rejects non-monotonic keyframes, segment mismatches, out-of-range values, and unknown keys', () => {
      const badCurves: unknown[] = [
        { keyframes: [{ x: 0, y: 0 }], segments: [] },
        { keyframes: [{ x: 5, y: 0 }, { x: 5, y: 1 }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 5, y: 0 }, { x: 2, y: 1 }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [{ kind: 'square' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: Number.NaN }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [{ kind: 'linear', extra: 1 }] },
      ];
      for (const bad of badCurves) {
        expect(() => validatePiecewiseCurve(bad)).toThrowError(
          expect.objectContaining({ code: 'E_BAD_CONFIG' }),
        );
      }

      const base = createEmptyExcitationProgram('distance_x', 50);
      const badPrograms: unknown[] = [
        { ...base, version: 2 },
        { ...base, domain: 'lap_s' },
        { ...base, span: 0 },
        { ...base, tailDurationS: -0.1 },
        { ...base, road: { corners: [null, null, null] } },
        { ...base, grip: { corners: [createLinearPiecewiseCurve(0, 0.01, 10, 1), null, null, null] } },
        { ...base, driver: { steerDeg: null, throttle: createLinearPiecewiseCurve(0, 0, 10, 1.5), brake: null } },
        { ...base, extraChannel: null },
      ];
      for (const bad of badPrograms) {
        expect(() => validateExcitationProgram(bad)).toThrowError(
          expect.objectContaining({ code: 'E_BAD_CONFIG' }),
        );
      }
    });
  });

  describe('DepartureDiagnosisV1 and flags bits 6..8', () => {
    it('round-trips all 5 departure kinds alongside v5 flags and validates diagnosis payloads', () => {
      expect(DEPARTURE_KINDS).toEqual([
        'none',
        'wheel_lockup',
        'rear_oversteer_spin',
        'front_understeer_plough',
        'bottoming_instability',
      ]);
      expect(DEFAULT_DEPARTURE_DIAGNOSIS).toEqual(createNoDepartureDiagnosis());

      for (const [code, kind] of DEPARTURE_CODE_TO_KIND.entries()) {
        expect(isDepartureKind(kind)).toBe(true);
        expect(DEPARTURE_KIND_TO_CODE[kind]).toBe(code);

        const flags = encodeTelemetrySampleFlags({
          bottomed: true,
          lifted: code % 2 === 1,
          excitationActive: true,
          lockWheel: 'FR',
          departureKind: kind,
        });
        expect((flags & TELEMETRY_SAMPLE_FLAGS.DEPARTURE_MASK) >> TELEMETRY_SAMPLE_FLAGS.DEPARTURE_SHIFT)
          .toBe(code);
        expect(decodeTelemetrySampleDepartureKind(flags)).toBe(kind);
        expect(decodeTelemetrySampleLockWheel(flags)).toBe('FR');
      }

      // Leaving departureKind omitted preserves exact v0.8.0 flags integer
      const legacyFlags = encodeTelemetrySampleFlags({
        bottomed: true,
        lifted: false,
        excitationActive: true,
        lockWheel: 'FL',
      });
      expect(legacyFlags & TELEMETRY_SAMPLE_FLAGS.DEPARTURE_MASK).toBe(0);
      expect(decodeTelemetrySampleDepartureKind(legacyFlags)).toBe('none');

      const diag: DepartureDiagnosisV1 = {
        kind: 'rear_oversteer_spin',
        triggerTimeS: 1.42,
        triggerDistanceM: 38.6,
        wheel: 'RL',
        reason: 'Rear axle grip exceeded under combined braking/yaw',
        detail: '|beta| = 27.4 deg > 25 deg',
      };
      expect(validateDepartureDiagnosis(diag)).toBe(diag);
      expect(validateDepartureDiagnosis(createNoDepartureDiagnosis())).toEqual(DEFAULT_DEPARTURE_DIAGNOSIS);

      expect(() => validateDepartureDiagnosis({
        ...createNoDepartureDiagnosis(),
        triggerTimeS: 0.5,
      })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
      expect(() => validateDepartureDiagnosis({
        ...diag,
        kind: 'unknown_spin',
      })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    });
  });

  describe('84-f64 (672 B) v6 telemetry tail extension', () => {
    it('extends 72-f64 v5 layout cleanly with 12 tail columns and supports ring/validation for both strides', () => {
      expect(TELEMETRY_SAMPLE_V5_WORD_COUNT).toBe(72);
      expect(TELEMETRY_SAMPLE_V5_BYTE_LENGTH).toBe(576);
      expect(TELEMETRY_SAMPLE_V6_WORD_COUNT).toBe(84);
      expect(TELEMETRY_SAMPLE_V6_BYTE_LENGTH).toBe(672);

      // Exact prefix compatibility across 0..71
      for (const entry of TELEMETRY_SAMPLE_V5_LAYOUT.entries) {
        expect(TELEMETRY_SAMPLE_V6_FIELDS[entry.name]).toEqual(entry);
      }

      // Exact frozen tail offsets 72..83
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.torsion_torque_nm).toBe(72);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.arb_torque_nm).toBe(76);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.grip_scale).toBe(78);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.sideslip_deg).toBe(82);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.aero_balance_dyn_pct).toBe(83);
      expect(TELEMETRY_SAMPLE_V6_LAYOUT.entries.at(-1)?.byteEnd).toBe(671);

      // Ring buffer operates natively on 84-f64 samples
      const ringV6 = new TelemetrySampleRing(8, TELEMETRY_SAMPLE_V6_WORD_COUNT);
      const sampleCount = 3;
      const words = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
      for (let i = 0; i < sampleCount; i += 1) {
        const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.torsion_torque_nm] = 120 + i;
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.grip_scale] = 0.85;
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.sideslip_deg] = -4.2;
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.aero_balance_dyn_pct] = 43.5;
      }

      const payload = {
        experimentConfigHash: HASH_A,
        segment: 0,
        sampleCount,
        reset: false,
        words: words.buffer,
      };
      expect(validateTelemetrySamplesPayload(payload, 84)).toBe(payload);
      expect(validateTelemetrySamplesPayload(payload)).toBe(payload);
      expect(() => validateTelemetrySamplesPayload(payload, 72)).toThrowError(
        expect.objectContaining({ code: 'E_BUFFER_DETACHED' }),
      );

      ringV6.pushBuffer(words.buffer, HASH_A, false);
      const drained = ringV6.drain();
      expect(drained).not.toBeNull();
      expect(drained!.sampleCount).toBe(3);
      expect(drained!.words.length).toBe(3 * 84);
      expect(drained!.words[2 * 84 + TELEMETRY_SAMPLE_V6_OFFSETS.torsion_torque_nm]).toBe(122);
      expect(drained!.words[2 * 84 + TELEMETRY_SAMPLE_V6_OFFSETS.aero_balance_dyn_pct]).toBe(43.5);

      // ReplaySeriesData accepts both v5 (72) and v6 (84) strides
      const v6Series = {
        ...makeReplaySeriesData(sampleCount),
        stride: 84 as const,
        words: words.buffer.slice(0),
        summary: {
          samples: 3,
          cplvN: 100,
          minGapMm: 20,
          minRideHeightMm: 25,
          bottomMs: 0,
          liftMs: 0,
          peakHeaveMm: 5,
          peakRollDeg: 1,
          peakPitchDeg: 0.5,
          settleS: 0.3,
          brakeDistM: 0,
          peakDecelG: 0,
          peakLatG: 0,
          firstLockup: null,
          yawDelayMs: 0,
          steadyUndersteerDeg: 0,
          departure: createNoDepartureDiagnosis(),
        },
      };
      expect(validateReplaySeriesData(v6Series)).toBe(v6Series);
      expect(() => validateReplaySeriesData({ ...v6Series, stride: 72 })).toThrowError(
        expect.objectContaining({ code: 'E_BUFFER_DETACHED' }),
      );
      expect(HASH_B.length).toBe(64);
    });
  });

  describe('GraphicsSettingsV1', () => {
    it('validates all built-in presets, detects custom divergence, and enforces bounds', () => {
      expect(GRAPHICS_SETTINGS_FIELDS).toHaveLength(8);
      for (const tier of ['performance', 'balanced', 'high', 'extreme'] as const) {
        const preset = GRAPHICS_SETTINGS_PRESETS[tier];
        expect(validateGraphicsSettings(preset)).toBe(preset);
        expect(detectGraphicsPresetTier(preset)).toBe(tier);
      }

      expect(resolveGraphicsSettings()).toEqual(DEFAULT_GRAPHICS_SETTINGS);
      expect(resolveGraphicsSettings({ preset: 'extreme' })).toEqual(GRAPHICS_SETTINGS_PRESETS.extreme);

      const custom = resolveGraphicsSettings({ preset: 'high', renderScalePct: 175 });
      expect(custom.preset).toBe('custom');
      expect(custom.renderScalePct).toBe(175);
      expect(custom.geometryTier).toBe('highPoly');
      expect(validateGraphicsSettings(custom)).toBe(custom);

      const invalidSettings: Array<Partial<GraphicsSettingsV1> & Record<string, unknown>> = [
        { ...DEFAULT_GRAPHICS_SETTINGS, renderScalePct: 49 },
        { ...DEFAULT_GRAPHICS_SETTINGS, renderScalePct: 201 },
        { ...DEFAULT_GRAPHICS_SETTINGS, antiAliasing: 'taa' as never },
        { ...DEFAULT_GRAPHICS_SETTINGS, geometryTier: 'ultra' as never },
        { ...DEFAULT_GRAPHICS_SETTINGS, shadowResolution: 512 as never },
        { ...DEFAULT_GRAPHICS_SETTINGS, gtaoTier: 'quarter' as never },
        { ...DEFAULT_GRAPHICS_SETTINGS, bloomIntensity: -0.1 },
        { ...DEFAULT_GRAPHICS_SETTINGS, bloomIntensity: 2.5 },
        { ...DEFAULT_GRAPHICS_SETTINGS, fpsCap: '90' as never },
        { ...DEFAULT_GRAPHICS_SETTINGS, unknownOpt: true },
      ];
      for (const bad of invalidSettings) {
        expect(() => validateGraphicsSettings(bad)).toThrowError(
          expect.objectContaining({ code: 'E_BAD_CONFIG' }),
        );
      }
    });
  });
});
