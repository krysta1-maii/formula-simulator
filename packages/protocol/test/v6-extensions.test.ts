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
  SETUP_V1_FIELDS,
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
  VEHICLE_SPEC_V1_FIELDS,
  createEmptyExcitationFunctions,
  createLinearPiecewiseCurve,
  createNoDepartureDiagnosis,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  detectGraphicsPresetTier,
  encodeTelemetrySampleFlags,
  getSubsystemForField,
  hasActiveExcitation,
  isDepartureKind,
  isSubsystemId,
  resolveGraphicsSettings,
  validateDepartureDiagnosis,
  validateExcitationFunctions,
  validateGraphicsSettings,
  validatePiecewiseCurve,
  validateTelemetrySamplesPayload,
  type DepartureDiagnosisV1,
  type ExcitationFunctionsV1,
  type GraphicsSettingsV1,
  type PiecewiseCurveV1,
  type SubsystemFieldPath,
} from '../src';
import { HASH_A } from './fixtures';

describe('subsystem partition, piecewise excitations, departure diagnosis, telemetry v6, and graphics', () => {
  describe('11-subsystem registry over 100% of VehicleSpecV1 + SetupV1', () => {
    it('partitions every VehicleSpecV1 and SetupV1 field cleanly without gaps or duplicates', () => {
      expect(SUBSYSTEM_IDS).toHaveLength(11);
      expect(SUBSYSTEM_METADATA_LIST).toHaveLength(11);

      const seenVehicle: string[] = [];
      const seenSetup: string[] = [];
      const seenCodes = new Set<string>();

      for (const id of SUBSYSTEM_IDS) {
        expect(isSubsystemId(id)).toBe(true);
        const meta = SUBSYSTEM_REGISTRY[id];
        expect(meta.id).toBe(id);
        expect(seenCodes.has(meta.code)).toBe(false);
        seenCodes.add(meta.code);
        expect(meta.fieldPaths.length).toBe(meta.vehicleFields.length + meta.setupFields.length);
        expect(meta.fieldPaths.length).toBeGreaterThan(0);

        for (const f of meta.vehicleFields) {
          seenVehicle.push(f);
          expect(getSubsystemForField(`vehicle.${f}`)).toBe(id);
        }
        for (const f of meta.setupFields) {
          seenSetup.push(f);
          expect(getSubsystemForField(`setup.${f}`)).toBe(id);
        }
      }

      expect(new Set(seenVehicle).size).toBe(seenVehicle.length);
      expect(new Set(seenSetup).size).toBe(seenSetup.length);
      expect([...seenVehicle].sort()).toEqual([...VEHICLE_SPEC_V1_FIELDS].sort());
      expect([...seenSetup].sort()).toEqual([...SETUP_V1_FIELDS].sort());
      expect(Object.keys(FIELD_PATH_TO_SUBSYSTEM)).toHaveLength(
        VEHICLE_SPEC_V1_FIELDS.length + SETUP_V1_FIELDS.length,
      );

      for (const f of VEHICLE_SPEC_V1_FIELDS) {
        expect(FIELD_PATH_TO_SUBSYSTEM[`vehicle.${f}` as SubsystemFieldPath]).toBeTruthy();
      }
      for (const f of SETUP_V1_FIELDS) {
        expect(FIELD_PATH_TO_SUBSYSTEM[`setup.${f}` as SubsystemFieldPath]).toBeTruthy();
      }
      expect(isSubsystemId('unknownSubsystem')).toBe(false);
      expect(isSubsystemId(null)).toBe(false);
    });
  });

  describe('PiecewiseCurveV1 and ExcitationFunctionsV1', () => {
    it('supports all 5 waveforms, both domains, and 4 boundary channels without tailDurationS', () => {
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
      expect(validatePiecewiseCurve(multiSegCurve, 'road')).toBe(multiSegCurve);

      const excitation: ExcitationFunctionsV1 = {
        domain: 'distance_x',
        span: 120,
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

      expect(validateExcitationFunctions(excitation)).toBe(excitation);
      expect(hasActiveExcitation(excitation)).toBe(true);

      const empty = createEmptyExcitationFunctions('time_t', 4);
      expect(validateExcitationFunctions(empty)).toBe(empty);
      expect(hasActiveExcitation(empty)).toBe(false);
      expect(hasActiveExcitation(null)).toBe(false);
    });

    it('rejects non-monotonic keyframes, segment mismatches, legacy tailDurationS, and unknown keys', () => {
      const badCurves: unknown[] = [
        { keyframes: [{ x: 0, y: 0 }], segments: [] },
        { keyframes: [{ x: 5, y: 0 }, { x: 5, y: 1 }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 5, y: 0 }, { x: 2, y: 1 }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [{ kind: 'square' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: Number.NaN }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [{ kind: 'linear', extra: 1 }] },
        { keyframes: [{ x: 0, y: 0, extra: 1 }, { x: 1, y: 1 }], segments: [{ kind: 'linear' }] },
        { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 1 }], segments: [{ kind: 'sawtooth', cycles: -1 }] },
      ];
      for (const bad of badCurves) {
        expect(() => validatePiecewiseCurve(bad)).toThrowError(
          expect.objectContaining({ code: 'E_BAD_CONFIG' }),
        );
      }

      const base = createEmptyExcitationFunctions('distance_x', 50);
      const badExcitations: unknown[] = [
        { ...base, domain: 'lap_s' },
        { ...base, span: 0 },
        { ...base, span: -5 },
        { ...base, tailDurationS: 0.6 },
        { ...base, road: { corners: [null, null, null] } },
        { ...base, road: { corners: [null, null, null, null, null] } },
        { ...base, extraChannel: null },
      ];
      for (const bad of badExcitations) {
        expect(() => validateExcitationFunctions(bad)).toThrowError(
          expect.objectContaining({ code: 'E_BAD_CONFIG' }),
        );
      }
    });
  });

  describe('DepartureDiagnosisV1 and telemetry sample v6 84-word layout', () => {
    it('encodes and decodes all 5 departure kinds in telemetry flags bits 6..8', () => {
      expect(DEPARTURE_KINDS).toEqual([
        'none',
        'wheel_lockup',
        'rear_oversteer_spin',
        'front_understeer_plough',
        'bottoming_instability',
      ]);
      for (const kind of DEPARTURE_KINDS) {
        expect(isDepartureKind(kind)).toBe(true);
        const code = DEPARTURE_KIND_TO_CODE[kind];
        expect(DEPARTURE_CODE_TO_KIND[code]).toBe(kind);
        const flags = encodeTelemetrySampleFlags({
          bottomed: true,
          lifted: true,
          excitationActive: true,
          lockWheel: 'RL',
          departureKind: kind,
        });
        expect(flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED).toBe(TELEMETRY_SAMPLE_FLAGS.BOTTOMED);
        expect(decodeTelemetrySampleLockWheel(flags)).toBe('RL');
        expect(decodeTelemetrySampleDepartureKind(flags)).toBe(kind);
      }

      expect(validateDepartureDiagnosis(createNoDepartureDiagnosis())).toEqual(DEFAULT_DEPARTURE_DIAGNOSIS);
      const spin: DepartureDiagnosisV1 = {
        kind: 'rear_oversteer_spin',
        triggerTimeS: 1.42,
        triggerDistanceM: 48.5,
        wheel: 'RR',
        reason: 'Rear axle exceeded lateral slip envelope',
        detail: 'beta > 18 deg',
      };
      expect(validateDepartureDiagnosis(spin)).toBe(spin);
      expect(() => validateDepartureDiagnosis({ ...spin, reason: '' })).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
    });

    it('preserves 84-word (672 B) telemetry layout offsets and validates 72/84 strides', () => {
      expect(TELEMETRY_SAMPLE_V5_WORD_COUNT).toBe(72);
      expect(TELEMETRY_SAMPLE_V5_BYTE_LENGTH).toBe(576);
      expect(TELEMETRY_SAMPLE_V6_WORD_COUNT).toBe(84);
      expect(TELEMETRY_SAMPLE_V6_BYTE_LENGTH).toBe(672);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.torsion_torque_nm).toBe(72);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.arb_torque_nm).toBe(76);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.grip_scale).toBe(78);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.sideslip_deg).toBe(82);
      expect(TELEMETRY_SAMPLE_V6_OFFSETS.aero_balance_dyn_pct).toBe(83);
      expect(TELEMETRY_SAMPLE_V6_FIELDS.aero_balance_dyn_pct.byteEnd).toBe(671);
      expect(TELEMETRY_SAMPLE_V6_LAYOUT.entries.slice(0, TELEMETRY_SAMPLE_V5_LAYOUT.entries.length))
        .toEqual(TELEMETRY_SAMPLE_V5_LAYOUT.entries);

      const ring = new TelemetrySampleRing(8, TELEMETRY_SAMPLE_V6_WORD_COUNT);
      const batch = new Float64Array(2 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
      batch[0] = 1;
      batch[83] = 44.5;
      batch[84] = 2;
      batch[167] = 45.2;
      ring.pushBuffer(batch.buffer, HASH_A, false);
      const drained = ring.drain();
      expect(drained?.sampleCount).toBe(2);
      expect(drained?.words[83]).toBe(44.5);
      expect(drained?.words[167]).toBe(45.2);

      const payload = {
        experimentConfigHash: HASH_A,
        segment: 0,
        sampleCount: 2,
        reset: false,
        words: batch.buffer,
      };
      expect(validateTelemetrySamplesPayload(payload, 84)).toBe(payload);
    });
  });

  describe('GraphicsSettingsV1 presets and validation', () => {
    it('resolves built-in presets, detects custom overrides, and rejects invalid fields', () => {
      expect(GRAPHICS_SETTINGS_FIELDS).toHaveLength(8);
      expect(DEFAULT_GRAPHICS_SETTINGS).toBe(GRAPHICS_SETTINGS_PRESETS.balanced);
      expect(validateGraphicsSettings(DEFAULT_GRAPHICS_SETTINGS)).toBe(DEFAULT_GRAPHICS_SETTINGS);

      const resolved = resolveGraphicsSettings({ preset: 'extreme', bloomIntensity: 0.42 });
      expect(resolved.preset).toBe('custom');
      expect(resolved.shadowResolution).toBe(8192);
      expect(resolved.bloomIntensity).toBe(0.42);
      expect(detectGraphicsPresetTier(GRAPHICS_SETTINGS_PRESETS.high)).toBe('high');

      const bad: Partial<GraphicsSettingsV1>[] = [
        { ...DEFAULT_GRAPHICS_SETTINGS, renderScalePct: 30 },
        { ...DEFAULT_GRAPHICS_SETTINGS, shadowResolution: 512 as GraphicsSettingsV1['shadowResolution'] },
        { ...DEFAULT_GRAPHICS_SETTINGS, bloomIntensity: 3 },
      ];
      for (const item of bad) {
        expect(() => validateGraphicsSettings(item)).toThrowError(
          expect.objectContaining({ code: 'E_BAD_CONFIG' }),
        );
      }
    });
  });
});
