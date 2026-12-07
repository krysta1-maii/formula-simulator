import {
  PLAYBACK_RATE_MAX, PLAYBACK_RATE_MIN,
  type CameraMode, type ChassisPreset, type ConditionV3, type ConfigWarning,
  type LoadUnit, type PlaybackRate, type QualityPreset, type Regime, type RenderBackend,
  type RigConfigV3, type SetupV3, type SpecV3, type TireCompound, type Venue, type ViewV3,
} from '@fs01/protocol';
import {
  APP_VERSION, CHASSIS_PRESETS, CONDITION_NUMERIC_RANGES, LEGACY_MODERN_V07,
  PLAYBACK_RATES, RIG_DEFAULTS, SETUP_NUMERIC_RANGES, SPEC_NUMERIC_RANGES, STORAGE_KEYS,
  STORAGE_SCHEMA_VERSION, VALID_CAMERA_MODES, VALID_CHASSIS_PRESETS,
  VALID_QUALITY_PRESETS, VALID_REGIMES, VALID_RENDER_BACKENDS, VALID_TIRE_COMPOUNDS,
  VALID_UNITS, VALID_VENUES, createDefaultRigConfig,
} from './defaults';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PersistenceGroup = 'setup' | 'condition' | 'view';

export interface MigrationIssue {
  readonly code: 'E_MIGRATION';
  readonly group: PersistenceGroup | 'storage';
  readonly key: string;
  readonly message: string;
  readonly recoveredFromV2: boolean;
}

export interface LoadPersistedConfigResult {
  readonly config: RigConfigV3;
  readonly warnings: ConfigWarning[];
  readonly issues: MigrationIssue[];
  readonly sources: Readonly<Record<PersistenceGroup, 'v3' | 'v2' | 'v1' | 'default'>>;
  readonly migratedGroups: PersistenceGroup[];
  readonly memoryOnly: boolean;
}

export interface SetupSheetEnvelopeV3 {
  readonly schemaVersion: 3;
  readonly appVersion: string;
  readonly exportedAt: string;
  readonly spec: SpecV3;
  readonly setup: SetupV3;
  readonly condition: ConditionV3;
  readonly view: ViewV3;
}

export interface ImportSetupSheetResult {
  readonly spec: SpecV3;
  readonly setup: SetupV3;
  readonly condition?: ConditionV3;
  readonly view?: ViewV3;
  readonly warnings: ConfigWarning[];
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INPUT_STRIP_KEYS = new Set([
  'steer', 'steerDeg', 'steerHold', 'throttle', 'brake', 'excitationLoop', 'excitation',
]);

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function nearly(a: number, b: number, eps = 1e-4): boolean {
  return Math.abs(a - b) <= eps;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasForbiddenKeys(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (isPlainRecord(value[key]) && hasForbiddenKeys(value[key])) return true;
  }
  return false;
}

function parseJsonSafe(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (hasForbiddenKeys(parsed)) {
      return { ok: false, error: 'Rejected prototype-polluting key in JSON' };
    }
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid JSON' };
  }
}

function coerceNumber(value: unknown, legacyCoerce: boolean): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (legacyCoerce && typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function sanitizeNumber(
  raw: unknown,
  fallback: number,
  range: readonly [number, number],
  path: string,
  legacyCoerce: boolean,
  warnings: ConfigWarning[],
): number {
  if (raw === undefined) return fallback;
  const parsed = coerceNumber(raw, legacyCoerce);
  if (parsed === null) {
    warnings.push({ path, code: 'invalidType', message: `${path} must be a finite number` });
    return fallback;
  }
  const clamped = clamp(parsed, range[0], range[1]);
  if (clamped !== parsed) {
    warnings.push({ path, code: 'clamped', message: `${path} clamped to [${range[0]}, ${range[1]}]` });
  }
  return clamped;
}

function sanitizeBoolean(
  raw: unknown,
  fallback: boolean,
  path: string,
  warnings: ConfigWarning[],
): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') {
    warnings.push({ path, code: 'invalidType', message: `${path} must be a boolean` });
    return fallback;
  }
  return raw;
}

function sanitizeEnum<T extends string>(
  raw: unknown,
  valid: ReadonlySet<T>,
  fallback: T,
  path: string,
  warnings: ConfigWarning[],
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !valid.has(raw as T)) {
    warnings.push({ path, code: 'invalidEnum', message: `${path} has invalid enum value` });
    return fallback;
  }
  return raw as T;
}

export function detectChassisPreset(spec: Omit<SpecV3, 'chassisPreset'>): ChassisPreset {
  for (const preset of Object.values(CHASSIS_PRESETS)) {
    const matches =
      nearly(spec.wheelbase, preset.wheelbase)
      && nearly(spec.trackFront, preset.trackFront)
      && nearly(spec.trackRear, preset.trackRear)
      && nearly(spec.wheelRadius, preset.wheelRadius)
      && nearly(spec.tireWidthF, preset.tireWidthF)
      && nearly(spec.tireWidthR, preset.tireWidthR)
      && nearly(spec.dryMass, preset.dryMass, 0.5)
      && nearly(spec.inertiaScale, preset.inertiaScale)
      && nearly(spec.maxDriveTorque, preset.maxDriveTorque, 0.5)
      && nearly(spec.maxBrakeTorque, preset.maxBrakeTorque, 0.5)
      && nearly(spec.aeroRefClA, preset.aeroRefClA)
      && nearly(spec.aeroRefCdA, preset.aeroRefCdA);
    if (matches) return preset.id;
  }
  return 'custom';
}

function shouldUpgradeLegacyModernGeometry(
  rawSpec: Record<string, unknown>,
  schemaVersion: number,
  isFlatV1: boolean,
): boolean {
  if (schemaVersion >= 2) return false;
  const preset = rawSpec.chassisPreset;
  if (isFlatV1) {
    if (preset !== undefined && preset !== 'modern') return false;
  } else if (preset !== 'modern') {
    return false;
  }
  const wb = coerceNumber(rawSpec.wheelbase, true);
  const tf = coerceNumber(rawSpec.trackFront, true);
  const tr = coerceNumber(rawSpec.trackRear, true);
  const wr = coerceNumber(rawSpec.wheelRadius, true);
  if (wb === null || tf === null || tr === null || wr === null) return false;
  if (
    !nearly(wb, LEGACY_MODERN_V07.wheelbase)
    || !nearly(tf, LEGACY_MODERN_V07.trackFront)
    || !nearly(tr, LEGACY_MODERN_V07.trackRear)
    || !nearly(wr, LEGACY_MODERN_V07.wheelRadius)
  ) {
    return false;
  }
  if (rawSpec.tireWidthF !== undefined) {
    const twf = coerceNumber(rawSpec.tireWidthF, true);
    if (twf === null || !nearly(twf, LEGACY_MODERN_V07.tireWidthF)) return false;
  }
  if (rawSpec.tireWidthR !== undefined) {
    const twr = coerceNumber(rawSpec.tireWidthR, true);
    if (twr === null || !nearly(twr, LEGACY_MODERN_V07.tireWidthR)) return false;
  }
  return true;
}

function sanitizeSpecAndSetup(
  rawSpec: Record<string, unknown>,
  rawSetup: Record<string, unknown>,
  options: { legacyCoerce: boolean; schemaVersion: number; isFlatV1: boolean },
  warnings: ConfigWarning[],
): { spec: SpecV3; setup: SetupV3 } {
  const { legacyCoerce, schemaVersion, isFlatV1 } = options;

  // §2.6 item 4: apply valid chassisPreset first, then explicit spec fields, then detect preset.
  const specBase: SpecV3 = { ...RIG_DEFAULTS.spec };
  if (rawSpec.chassisPreset !== undefined) {
    if (typeof rawSpec.chassisPreset === 'string' && VALID_CHASSIS_PRESETS.has(rawSpec.chassisPreset)) {
      if (rawSpec.chassisPreset === 'modern' || rawSpec.chassisPreset === 'lightweight') {
        const preset = CHASSIS_PRESETS[rawSpec.chassisPreset];
        Object.assign(specBase, {
          chassisPreset: preset.id,
          wheelbase: preset.wheelbase,
          trackFront: preset.trackFront,
          trackRear: preset.trackRear,
          wheelRadius: preset.wheelRadius,
          tireWidthF: preset.tireWidthF,
          tireWidthR: preset.tireWidthR,
          dryMass: preset.dryMass,
          inertiaScale: preset.inertiaScale,
          maxDriveTorque: preset.maxDriveTorque,
          maxBrakeTorque: preset.maxBrakeTorque,
          aeroRefClA: preset.aeroRefClA,
          aeroRefCdA: preset.aeroRefCdA,
        });
      }
    } else {
      warnings.push({ path: 'spec.chassisPreset', code: 'invalidEnum', message: 'Invalid chassisPreset' });
    }
  }

  const spec: SpecV3 = { ...specBase };
  const specKeys = Object.keys(SPEC_NUMERIC_RANGES) as Array<Exclude<keyof SpecV3, 'chassisPreset'>>;
  for (const key of specKeys) {
    spec[key] = sanitizeNumber(
      rawSpec[key], specBase[key], SPEC_NUMERIC_RANGES[key], `spec.${key}`, legacyCoerce, warnings,
    );
  }

  // §2.7 item 5: upgrade legacy v0.7 modern 6-dim geometry when schemaVersion < 2.
  if (shouldUpgradeLegacyModernGeometry(rawSpec, schemaVersion, isFlatV1)) {
    spec.wheelbase = CHASSIS_PRESETS.modern.wheelbase;
    spec.trackFront = CHASSIS_PRESETS.modern.trackFront;
    spec.trackRear = CHASSIS_PRESETS.modern.trackRear;
    spec.wheelRadius = CHASSIS_PRESETS.modern.wheelRadius;
    spec.tireWidthF = CHASSIS_PRESETS.modern.tireWidthF;
    spec.tireWidthR = CHASSIS_PRESETS.modern.tireWidthR;
  }

  const setup: SetupV3 = { ...RIG_DEFAULTS.setup };
  const setupKeys = Object.keys(SETUP_NUMERIC_RANGES) as Array<Exclude<keyof SetupV3, 'tireCompound'>>;
  for (const key of setupKeys) {
    setup[key] = sanitizeNumber(
      rawSetup[key], RIG_DEFAULTS.setup[key], SETUP_NUMERIC_RANGES[key], `setup.${key}`, legacyCoerce, warnings,
    );
  }
  setup.tireCompound = sanitizeEnum<TireCompound>(
    rawSetup.tireCompound, VALID_TIRE_COMPOUNDS, RIG_DEFAULTS.setup.tireCompound, 'setup.tireCompound', warnings,
  );

  // §2.7 item 7: legacy total mass splitting ONLY when mass is explicitly given without dryMass/fuelMass.
  const hasExplicitDry = rawSpec.dryMass !== undefined;
  const hasExplicitFuel = rawSetup.fuelMass !== undefined;
  const rawLegacyMass = rawSetup.mass !== undefined ? rawSetup.mass : rawSpec.mass;
  if (rawLegacyMass !== undefined && !hasExplicitDry && !hasExplicitFuel) {
    const parsedMass = coerceNumber(rawLegacyMass, legacyCoerce);
    if (parsedMass !== null) {
      const targetMass = clamp(parsedMass, 580, 1110);
      const oldFuel = setup.fuelMass;
      const dry = clamp(targetMass - oldFuel, 580, 1000);
      const fuel = clamp(targetMass - dry, 0, 110);
      spec.dryMass = dry;
      setup.fuelMass = fuel;
    } else {
      warnings.push({ path: 'setup.mass', code: 'invalidType', message: 'mass must be a finite number' });
    }
  }

  spec.chassisPreset = detectChassisPreset(spec);

  // Record unknown fields on non-flat objects.
  if (!isFlatV1) {
    const knownSpec = new Set<string>(['chassisPreset', ...specKeys, 'mass']);
    for (const key of Object.keys(rawSpec)) {
      if (!knownSpec.has(key) && !INPUT_STRIP_KEYS.has(key)) {
        warnings.push({ path: `spec.${key}`, code: 'unknownField', message: `Unknown spec field: ${key}` });
      }
    }
    const knownSetup = new Set<string>(['tireCompound', ...setupKeys, 'mass']);
    for (const key of Object.keys(rawSetup)) {
      if (!knownSetup.has(key) && !INPUT_STRIP_KEYS.has(key)) {
        warnings.push({ path: `setup.${key}`, code: 'unknownField', message: `Unknown setup field: ${key}` });
      }
    }
  }

  return { spec, setup };
}

function sanitizeCondition(
  raw: Record<string, unknown>,
  options: { legacyCoerce: boolean; isFlatV1: boolean },
  warnings: ConfigWarning[],
): ConditionV3 {
  const { legacyCoerce, isFlatV1 } = options;
  const condition: ConditionV3 = { ...RIG_DEFAULTS.condition };
  condition.venue = sanitizeEnum<Venue>(raw.venue, VALID_VENUES, RIG_DEFAULTS.condition.venue, 'condition.venue', warnings);
  condition.regime = sanitizeEnum<Regime>(raw.regime, VALID_REGIMES, RIG_DEFAULTS.condition.regime, 'condition.regime', warnings);
  condition.slope = sanitizeNumber(raw.slope, RIG_DEFAULTS.condition.slope, CONDITION_NUMERIC_RANGES.slope, 'condition.slope', legacyCoerce, warnings);
  condition.bank = sanitizeNumber(raw.bank, RIG_DEFAULTS.condition.bank, CONDITION_NUMERIC_RANGES.bank, 'condition.bank', legacyCoerce, warnings);
  const rawGrip = raw.surfaceGrip !== undefined ? raw.surfaceGrip : (legacyCoerce ? raw.friction : undefined);
  condition.surfaceGrip = sanitizeNumber(rawGrip, RIG_DEFAULTS.condition.surfaceGrip, CONDITION_NUMERIC_RANGES.surfaceGrip, 'condition.surfaceGrip', legacyCoerce, warnings);
  condition.speedKph = sanitizeNumber(raw.speedKph, RIG_DEFAULTS.condition.speedKph, CONDITION_NUMERIC_RANGES.speedKph, 'condition.speedKph', legacyCoerce, warnings);
  condition.targetLatG = sanitizeNumber(raw.targetLatG, RIG_DEFAULTS.condition.targetLatG, CONDITION_NUMERIC_RANGES.targetLatG, 'condition.targetLatG', legacyCoerce, warnings);
  condition.turnRadiusM = sanitizeNumber(raw.turnRadiusM, RIG_DEFAULTS.condition.turnRadiusM, CONDITION_NUMERIC_RANGES.turnRadiusM, 'condition.turnRadiusM', legacyCoerce, warnings);
  condition.speedHold = sanitizeBoolean(raw.speedHold, RIG_DEFAULTS.condition.speedHold, 'condition.speedHold', warnings);

  if (!isFlatV1) {
    const known = new Set([
      'venue', 'regime', 'slope', 'bank', 'surfaceGrip', 'speedKph', 'targetLatG', 'turnRadiusM', 'speedHold',
      ...(legacyCoerce ? ['friction'] : []),
    ]);
    for (const key of Object.keys(raw)) {
      if (!known.has(key) && !INPUT_STRIP_KEYS.has(key)) {
        warnings.push({ path: `condition.${key}`, code: 'unknownField', message: `Unknown condition field: ${key}` });
      }
    }
  }
  return condition;
}

function snapPlaybackRate(value: number): PlaybackRate {
  let best: PlaybackRate = 1;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const rate of PLAYBACK_RATES) {
    const diff = Math.abs(value - rate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = rate;
    }
  }
  return best;
}

function sanitizeView(
  raw: Record<string, unknown>,
  options: { legacyCoerce: boolean; isFlatV1: boolean },
  warnings: ConfigWarning[],
): ViewV3 {
  const { legacyCoerce, isFlatV1 } = options;
  const view: ViewV3 = { ...RIG_DEFAULTS.view };
  view.units = sanitizeEnum<LoadUnit>(raw.units, VALID_UNITS, RIG_DEFAULTS.view.units, 'view.units', warnings);
  view.xray = sanitizeBoolean(raw.xray, RIG_DEFAULTS.view.xray, 'view.xray', warnings);
  view.showLoads = sanitizeBoolean(raw.showLoads, RIG_DEFAULTS.view.showLoads, 'view.showLoads', warnings);
  view.showTireForces = sanitizeBoolean(raw.showTireForces, RIG_DEFAULTS.view.showTireForces, 'view.showTireForces', warnings);
  view.showAeroCoP = sanitizeBoolean(raw.showAeroCoP, RIG_DEFAULTS.view.showAeroCoP, 'view.showAeroCoP', warnings);
  view.showCG = sanitizeBoolean(raw.showCG, RIG_DEFAULTS.view.showCG, 'view.showCG', warnings);
  view.showLabels = sanitizeBoolean(raw.showLabels, RIG_DEFAULTS.view.showLabels, 'view.showLabels', warnings);
  view.showParts = sanitizeBoolean(raw.showParts, RIG_DEFAULTS.view.showParts, 'view.showParts', warnings);
  view.showTires = sanitizeBoolean(raw.showTires, RIG_DEFAULTS.view.showTires, 'view.showTires', warnings);
  view.cameraMode = sanitizeEnum<CameraMode>(raw.cameraMode, VALID_CAMERA_MODES, RIG_DEFAULTS.view.cameraMode, 'view.cameraMode', warnings);
  const sanitizedRate = sanitizeNumber(
    raw.playbackRate, RIG_DEFAULTS.view.playbackRate, [PLAYBACK_RATE_MIN, PLAYBACK_RATE_MAX],
    'view.playbackRate', legacyCoerce, warnings,
  );
  view.playbackRate = snapPlaybackRate(sanitizedRate);
  view.renderBackend = sanitizeEnum<RenderBackend>(
    raw.renderBackend, VALID_RENDER_BACKENDS, RIG_DEFAULTS.view.renderBackend, 'view.renderBackend', warnings,
  );
  view.qualityPreset = sanitizeEnum<QualityPreset>(
    raw.qualityPreset, VALID_QUALITY_PRESETS, RIG_DEFAULTS.view.qualityPreset, 'view.qualityPreset', warnings,
  );
  view.showBrakeGlow = sanitizeBoolean(raw.showBrakeGlow, RIG_DEFAULTS.view.showBrakeGlow, 'view.showBrakeGlow', warnings);
  view.showSparks = sanitizeBoolean(raw.showSparks, RIG_DEFAULTS.view.showSparks, 'view.showSparks', warnings);
  view.showTireMarks = sanitizeBoolean(raw.showTireMarks, RIG_DEFAULTS.view.showTireMarks, 'view.showTireMarks', warnings);
  view.showAeroFlow = sanitizeBoolean(raw.showAeroFlow, RIG_DEFAULTS.view.showAeroFlow, 'view.showAeroFlow', warnings);

  if (!isFlatV1) {
    const known = new Set(Object.keys(RIG_DEFAULTS.view));
    for (const key of Object.keys(raw)) {
      if (!known.has(key) && !INPUT_STRIP_KEYS.has(key)) {
        warnings.push({ path: `view.${key}`, code: 'unknownField', message: `Unknown view field: ${key}` });
      }
    }
  }
  return view;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Storage access blocked (e.g. private browsing / sandboxed iframe).
  }
  return null;
}

function safeGetItem(storage: StorageLike, key: string): { ok: true; value: string | null } | { ok: false; error: string } {
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Storage read failed' };
  }
}

function writeAndVerify(storage: StorageLike, key: string, serialized: string): boolean {
  try {
    storage.setItem(key, serialized);
    const readback = storage.getItem(key);
    return readback === serialized;
  } catch {
    return false;
  }
}

function serializeSetupV3(spec: SpecV3, setup: SetupV3): string {
  return JSON.stringify({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    appVersion: APP_VERSION,
    spec,
    setup,
  });
}

function serializeConditionV3(condition: ConditionV3): string {
  return JSON.stringify({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    condition,
  });
}

function serializeViewV3(view: ViewV3): string {
  return JSON.stringify({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    view,
  });
}

/**
 * Loads persisted RigConfigV3 with strict per-group v3 -> v2 -> v1 fallback and
 * lossless §2.7 migration. Never persists transient input fields and never
 * silently overwrites corrupt v3 or legacy v1/v2 keys.
 */
export function loadPersistedRigConfig(storageArg?: StorageLike | null): LoadPersistedConfigResult {
  const storage = storageArg === undefined ? getDefaultStorage() : storageArg;
  const config = createDefaultRigConfig();
  const warnings: ConfigWarning[] = [];
  const issues: MigrationIssue[] = [];
  const sources: Record<PersistenceGroup, 'v3' | 'v2' | 'v1' | 'default'> = {
    setup: 'default',
    condition: 'default',
    view: 'default',
  };
  const migratedGroups: PersistenceGroup[] = [];

  if (!storage) {
    warnings.push({ path: 'storage', code: 'missing', message: 'localStorage unavailable; running in memory-only mode' });
    return { config, warnings, issues, sources, migratedGroups, memoryOnly: true };
  }

  const readKey = (key: string): string | null => {
    const res = safeGetItem(storage, key);
    if (!res.ok) {
      warnings.push({ path: 'storage', code: 'missing', message: `Failed to read ${key}: ${res.error}` });
      return null;
    }
    return res.value;
  };

  const rawSetupV3 = readKey(STORAGE_KEYS.setupV3);
  const rawConditionV3 = readKey(STORAGE_KEYS.conditionV3);
  const rawViewV3 = readKey(STORAGE_KEYS.viewV3);
  const rawSetupV2 = readKey(STORAGE_KEYS.setupV2);
  const rawConditionV2 = readKey(STORAGE_KEYS.conditionV2);
  const rawViewV2 = readKey(STORAGE_KEYS.viewV2);
  const rawLegacyV1 = readKey(STORAGE_KEYS.legacyV1);

  const hasAnyLayeredKey =
    rawSetupV3 !== null || rawConditionV3 !== null || rawViewV3 !== null
    || rawSetupV2 !== null || rawConditionV2 !== null || rawViewV2 !== null;

  // §2.7 item 3: only fall back to legacy flat v1 when ALL SIX layered keys are absent.
  if (!hasAnyLayeredKey && rawLegacyV1 !== null) {
    const parsed = parseJsonSafe(rawLegacyV1);
    if (!parsed.ok || !isPlainRecord(parsed.value)) {
      issues.push({
        code: 'E_MIGRATION',
        group: 'setup',
        key: STORAGE_KEYS.legacyV1,
        message: parsed.ok ? 'Legacy v1 root must be an object' : parsed.error,
        recoveredFromV2: false,
      });
      return { config, warnings, issues, sources, migratedGroups, memoryOnly: false };
    }
    const flat = parsed.value;
    const schemaVersion = typeof flat.schemaVersion === 'number' ? flat.schemaVersion : 1;
    const { spec, setup } = sanitizeSpecAndSetup(flat, flat, {
      legacyCoerce: true, schemaVersion, isFlatV1: true,
    }, warnings);
    const condition = sanitizeCondition(flat, { legacyCoerce: true, isFlatV1: true }, warnings);
    const view = sanitizeView(flat, { legacyCoerce: true, isFlatV1: true }, warnings);
    config.spec = spec;
    config.setup = setup;
    config.condition = condition;
    config.view = view;
    sources.setup = 'v1';
    sources.condition = 'v1';
    sources.view = 'v1';

    // Write each v3 key independently and verify readback; preserve legacy v1.
    const writes: Array<[PersistenceGroup, string, string]> = [
      ['setup', STORAGE_KEYS.setupV3, serializeSetupV3(spec, setup)],
      ['condition', STORAGE_KEYS.conditionV3, serializeConditionV3(condition)],
      ['view', STORAGE_KEYS.viewV3, serializeViewV3(view)],
    ];
    for (const [group, key, serialized] of writes) {
      if (writeAndVerify(storage, key, serialized)) {
        migratedGroups.push(group);
      } else {
        issues.push({
          code: 'E_MIGRATION',
          group,
          key,
          message: `Failed write/readback verification for ${key}`,
          recoveredFromV2: false,
        });
      }
    }
    return { config, warnings, issues, sources, migratedGroups, memoryOnly: false };
  }

  // Group 1: setup (spec + setup)
  const tryLoadSetupV2 = (): { spec: SpecV3; setup: SetupV3 } | null => {
    if (rawSetupV2 === null) return null;
    const parsed = parseJsonSafe(rawSetupV2);
    if (!parsed.ok || !isPlainRecord(parsed.value)) {
      issues.push({
        code: 'E_MIGRATION',
        group: 'setup',
        key: STORAGE_KEYS.setupV2,
        message: parsed.ok ? 'v2 setup envelope must be an object' : parsed.error,
        recoveredFromV2: false,
      });
      return null;
    }
    const env = parsed.value;
    if (!isPlainRecord(env.spec) || !isPlainRecord(env.setup)) {
      issues.push({
        code: 'E_MIGRATION',
        group: 'setup',
        key: STORAGE_KEYS.setupV2,
        message: 'v2 setup envelope missing spec or setup layer',
        recoveredFromV2: false,
      });
      return null;
    }
    const schemaVersion = typeof env.schemaVersion === 'number' ? env.schemaVersion : 2;
    return sanitizeSpecAndSetup(env.spec, env.setup, {
      legacyCoerce: true, schemaVersion, isFlatV1: false,
    }, warnings);
  };

  if (rawSetupV3 !== null) {
    const parsed = parseJsonSafe(rawSetupV3);
    const validEnvelope = parsed.ok
      && isPlainRecord(parsed.value)
      && parsed.value.schemaVersion === STORAGE_SCHEMA_VERSION
      && isPlainRecord(parsed.value.spec)
      && isPlainRecord(parsed.value.setup);
    if (validEnvelope) {
      const env = parsed.value as { spec: Record<string, unknown>; setup: Record<string, unknown> };
      const { spec, setup } = sanitizeSpecAndSetup(env.spec, env.setup, {
        legacyCoerce: false, schemaVersion: STORAGE_SCHEMA_VERSION, isFlatV1: false,
      }, warnings);
      config.spec = spec;
      config.setup = setup;
      sources.setup = 'v3';
    } else {
      // Corrupt v3: emit E_MIGRATION, attempt read-only v2 recovery, NEVER overwrite corrupt v3!
      const recovered = tryLoadSetupV2();
      if (recovered) {
        config.spec = recovered.spec;
        config.setup = recovered.setup;
        sources.setup = 'v2';
      }
      issues.push({
        code: 'E_MIGRATION',
        group: 'setup',
        key: STORAGE_KEYS.setupV3,
        message: parsed.ok ? 'Corrupt or invalid v3 setup envelope' : `Corrupt v3 setup JSON: ${parsed.error}`,
        recoveredFromV2: recovered !== null,
      });
    }
  } else if (rawSetupV2 !== null) {
    const migrated = tryLoadSetupV2();
    if (migrated) {
      config.spec = migrated.spec;
      config.setup = migrated.setup;
      sources.setup = 'v2';
      if (writeAndVerify(storage, STORAGE_KEYS.setupV3, serializeSetupV3(migrated.spec, migrated.setup))) {
        migratedGroups.push('setup');
      } else {
        issues.push({
          code: 'E_MIGRATION',
          group: 'setup',
          key: STORAGE_KEYS.setupV3,
          message: 'Failed write/readback verification for setup v3 migration',
          recoveredFromV2: false,
        });
      }
    }
  }

  // Group 2: condition (note: v2 is a FLAT condition object, v3 is { schemaVersion: 3, condition })
  const tryLoadConditionV2 = (): ConditionV3 | null => {
    if (rawConditionV2 === null) return null;
    const parsed = parseJsonSafe(rawConditionV2);
    if (!parsed.ok || !isPlainRecord(parsed.value)) {
      issues.push({
        code: 'E_MIGRATION',
        group: 'condition',
        key: STORAGE_KEYS.conditionV2,
        message: parsed.ok ? 'v2 condition must be a flat object' : parsed.error,
        recoveredFromV2: false,
      });
      return null;
    }
    return sanitizeCondition(parsed.value, { legacyCoerce: true, isFlatV1: false }, warnings);
  };

  if (rawConditionV3 !== null) {
    const parsed = parseJsonSafe(rawConditionV3);
    const validEnvelope = parsed.ok
      && isPlainRecord(parsed.value)
      && parsed.value.schemaVersion === STORAGE_SCHEMA_VERSION
      && isPlainRecord(parsed.value.condition);
    if (validEnvelope) {
      const env = parsed.value as { condition: Record<string, unknown> };
      config.condition = sanitizeCondition(env.condition, { legacyCoerce: false, isFlatV1: false }, warnings);
      sources.condition = 'v3';
    } else {
      const recovered = tryLoadConditionV2();
      if (recovered) {
        config.condition = recovered;
        sources.condition = 'v2';
      }
      issues.push({
        code: 'E_MIGRATION',
        group: 'condition',
        key: STORAGE_KEYS.conditionV3,
        message: parsed.ok ? 'Corrupt or invalid v3 condition envelope' : `Corrupt v3 condition JSON: ${parsed.error}`,
        recoveredFromV2: recovered !== null,
      });
    }
  } else if (rawConditionV2 !== null) {
    const migrated = tryLoadConditionV2();
    if (migrated) {
      config.condition = migrated;
      sources.condition = 'v2';
      if (writeAndVerify(storage, STORAGE_KEYS.conditionV3, serializeConditionV3(migrated))) {
        migratedGroups.push('condition');
      } else {
        issues.push({
          code: 'E_MIGRATION',
          group: 'condition',
          key: STORAGE_KEYS.conditionV3,
          message: 'Failed write/readback verification for condition v3 migration',
          recoveredFromV2: false,
        });
      }
    }
  }

  // Group 3: view (note: v2 is a FLAT view object, v3 is { schemaVersion: 3, view })
  const tryLoadViewV2 = (): ViewV3 | null => {
    if (rawViewV2 === null) return null;
    const parsed = parseJsonSafe(rawViewV2);
    if (!parsed.ok || !isPlainRecord(parsed.value)) {
      issues.push({
        code: 'E_MIGRATION',
        group: 'view',
        key: STORAGE_KEYS.viewV2,
        message: parsed.ok ? 'v2 view must be a flat object' : parsed.error,
        recoveredFromV2: false,
      });
      return null;
    }
    return sanitizeView(parsed.value, { legacyCoerce: true, isFlatV1: false }, warnings);
  };

  if (rawViewV3 !== null) {
    const parsed = parseJsonSafe(rawViewV3);
    const validEnvelope = parsed.ok
      && isPlainRecord(parsed.value)
      && parsed.value.schemaVersion === STORAGE_SCHEMA_VERSION
      && isPlainRecord(parsed.value.view);
    if (validEnvelope) {
      const env = parsed.value as { view: Record<string, unknown> };
      config.view = sanitizeView(env.view, { legacyCoerce: false, isFlatV1: false }, warnings);
      sources.view = 'v3';
    } else {
      const recovered = tryLoadViewV2();
      if (recovered) {
        config.view = recovered;
        sources.view = 'v2';
      }
      issues.push({
        code: 'E_MIGRATION',
        group: 'view',
        key: STORAGE_KEYS.viewV3,
        message: parsed.ok ? 'Corrupt or invalid v3 view envelope' : `Corrupt v3 view JSON: ${parsed.error}`,
        recoveredFromV2: recovered !== null,
      });
    }
  } else if (rawViewV2 !== null) {
    const migrated = tryLoadViewV2();
    if (migrated) {
      config.view = migrated;
      sources.view = 'v2';
      if (writeAndVerify(storage, STORAGE_KEYS.viewV3, serializeViewV3(migrated))) {
        migratedGroups.push('view');
      } else {
        issues.push({
          code: 'E_MIGRATION',
          group: 'view',
          key: STORAGE_KEYS.viewV3,
          message: 'Failed write/readback verification for view v3 migration',
          recoveredFromV2: false,
        });
      }
    }
  }

  // §2.7 item 8: transient input ALWAYS resets to default on load.
  config.input = { ...RIG_DEFAULTS.input, excitation: null };

  return { config, warnings, issues, sources, migratedGroups, memoryOnly: false };
}

/**
 * Persists specified layers into v3 keys (excluding transient input) with readback verification.
 */
export function persistRigLayers(
  config: Pick<RigConfigV3, 'spec' | 'setup' | 'condition' | 'view'>,
  groups: readonly PersistenceGroup[] = ['setup', 'condition', 'view'],
  storageArg?: StorageLike | null,
): { ok: boolean; failedGroups: PersistenceGroup[] } {
  const storage = storageArg === undefined ? getDefaultStorage() : storageArg;
  if (!storage) return { ok: false, failedGroups: [...groups] };
  const failedGroups: PersistenceGroup[] = [];
  for (const group of groups) {
    let key: string;
    let payload: string;
    if (group === 'setup') {
      key = STORAGE_KEYS.setupV3;
      payload = serializeSetupV3(config.spec, config.setup);
    } else if (group === 'condition') {
      key = STORAGE_KEYS.conditionV3;
      payload = serializeConditionV3(config.condition);
    } else {
      key = STORAGE_KEYS.viewV3;
      payload = serializeViewV3(config.view);
    }
    if (!writeAndVerify(storage, key, payload)) {
      failedGroups.push(group);
    }
  }
  return { ok: failedGroups.length === 0, failedGroups };
}

/** Exports a versioned v3 JSON setup sheet (without transient input). */
export function exportSetupSheetJson(
  config: Pick<RigConfigV3, 'spec' | 'setup' | 'condition' | 'view'>,
): string {
  const envelope: SetupSheetEnvelopeV3 = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    appVersion: APP_VERSION,
    exportedAt: new Date().toISOString(),
    spec: { ...config.spec },
    setup: { ...config.setup },
    condition: { ...config.condition },
    view: { ...config.view },
  };
  return JSON.stringify(envelope, null, 2);
}

const KNOWN_SPEC_KEYS = new Set<string>(['chassisPreset', ...Object.keys(SPEC_NUMERIC_RANGES), 'mass']);
const KNOWN_SETUP_KEYS = new Set<string>(['tireCompound', ...Object.keys(SETUP_NUMERIC_RANGES), 'mass']);
const KNOWN_CONDITION_KEYS = new Set<string>([
  'venue', 'regime', 'speedHold', 'friction', ...Object.keys(CONDITION_NUMERIC_RANGES),
]);
const KNOWN_VIEW_KEYS = new Set<string>(Object.keys(RIG_DEFAULTS.view));

function hasAnyRecognizedKey(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (allowed.has(key)) return true;
  }
  return false;
}

/**
 * Imports and sanitizes a JSON setup sheet (supports v3, v2, and legacy v1 flat shapes).
 * Throws an Error on invalid JSON, empty/unrecognized payloads, or prototype-polluting keys.
 */
export function importSetupSheetJson(jsonText: string): ImportSetupSheetResult {
  const parsed = parseJsonSafe(jsonText);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error(parsed.ok ? 'Setup JSON root must be an object' : `Invalid setup JSON: ${parsed.error}`);
  }
  const root = parsed.value;
  const rootKeys = Object.keys(root);
  if (rootKeys.length === 0) {
    throw new Error('Invalid setup JSON: empty object');
  }
  if (root.spec !== undefined && !isPlainRecord(root.spec)) {
    throw new Error('Invalid setup JSON: spec must be an object');
  }
  if (root.setup !== undefined && !isPlainRecord(root.setup)) {
    throw new Error('Invalid setup JSON: setup must be an object');
  }
  if (root.condition !== undefined && !isPlainRecord(root.condition)) {
    throw new Error('Invalid setup JSON: condition must be an object');
  }
  if (root.view !== undefined && !isPlainRecord(root.view)) {
    throw new Error('Invalid setup JSON: view must be an object');
  }
  const warnings: ConfigWarning[] = [];

  if (isPlainRecord(root.spec) || isPlainRecord(root.setup)) {
    const rawSpec = isPlainRecord(root.spec) ? root.spec : {};
    const rawSetup = isPlainRecord(root.setup) ? root.setup : {};
    const rawCondition = isPlainRecord(root.condition) ? root.condition : null;
    const rawView = isPlainRecord(root.view) ? root.view : null;
    const hasRecognized =
      hasAnyRecognizedKey(rawSpec, KNOWN_SPEC_KEYS)
      || hasAnyRecognizedKey(rawSetup, KNOWN_SETUP_KEYS)
      || (rawCondition !== null && hasAnyRecognizedKey(rawCondition, KNOWN_CONDITION_KEYS))
      || (rawView !== null && hasAnyRecognizedKey(rawView, KNOWN_VIEW_KEYS));
    if (!hasRecognized) {
      throw new Error('Invalid setup JSON: no recognized spec/setup parameters found');
    }
    const schemaVersion = typeof root.schemaVersion === 'number' ? root.schemaVersion : 3;
    const legacyCoerce = schemaVersion < 3;
    const { spec, setup } = sanitizeSpecAndSetup(
      rawSpec,
      rawSetup,
      { legacyCoerce, schemaVersion, isFlatV1: false },
      warnings,
    );
    const result: {
      spec: SpecV3;
      setup: SetupV3;
      condition?: ConditionV3;
      view?: ViewV3;
      warnings: ConfigWarning[];
    } = { spec, setup, warnings };
    if (rawCondition !== null) {
      result.condition = sanitizeCondition(rawCondition, { legacyCoerce, isFlatV1: false }, warnings);
    }
    if (rawView !== null) {
      result.view = sanitizeView(rawView, { legacyCoerce, isFlatV1: false }, warnings);
    }
    return result;
  }

  if (typeof root.schemaVersion === 'number' && root.schemaVersion >= 2) {
    throw new Error('Invalid setup JSON: v2/v3 setup sheet must contain spec or setup');
  }

  // Flat legacy v1 setup JSON: require at least one recognized parameter key so
  // unrelated or empty JSON objects never silently reset the car to defaults.
  const hasFlatRecognized =
    hasAnyRecognizedKey(root, KNOWN_SPEC_KEYS)
    || hasAnyRecognizedKey(root, KNOWN_SETUP_KEYS)
    || hasAnyRecognizedKey(root, KNOWN_CONDITION_KEYS);
  if (!hasFlatRecognized) {
    throw new Error('Invalid setup JSON: unrecognized setup sheet format');
  }

  const schemaVersion = typeof root.schemaVersion === 'number' ? root.schemaVersion : 1;
  const { spec, setup } = sanitizeSpecAndSetup(root, root, {
    legacyCoerce: true, schemaVersion, isFlatV1: true,
  }, warnings);
  const condition = sanitizeCondition(root, { legacyCoerce: true, isFlatV1: true }, warnings);
  return { spec, setup, condition, warnings };
}

/* ==================== INDEPENDENT UI LAYOUT PERSISTENCE (P3) ==================== */

export const FS01_LAYOUT_STORAGE_KEY = 'fs01.ui.layout.v1' as const;
export const LAYOUT_SCHEMA_VERSION = 1 as const;
export const LAYOUT_PANEL_WIDTH_DEFAULT = 300 as const;
export const LAYOUT_PANEL_WIDTH_RANGE: readonly [number, number] = Object.freeze([260, 420] as const);
export const LAYOUT_OSC_DOCK_HEIGHT_DEFAULT = 220 as const;
export const LAYOUT_OSC_DOCK_HEIGHT_RANGE: readonly [number, number] = Object.freeze([160, 420] as const);

export interface LayoutPreferences {
  readonly leftPanelWidth: number;
  readonly rightPanelWidth: number;
  readonly oscDockHeight: number;
}

export interface LayoutPreferencesEnvelopeV1 {
  readonly schemaVersion: typeof LAYOUT_SCHEMA_VERSION;
  readonly leftPanelWidth: number;
  readonly rightPanelWidth: number;
  readonly oscDockHeight: number;
}

export interface MigrateLayoutPreferencesResult {
  readonly preferences: LayoutPreferences;
  readonly valid: boolean;
  readonly migrated: boolean;
  readonly reason: string | null;
}

export interface LoadLayoutPreferencesResult {
  readonly preferences: LayoutPreferences;
  readonly source: 'v1' | 'migrated' | 'default';
  readonly migrated: boolean;
  readonly fallbackReason: string | null;
}

export function createDefaultLayoutPreferences(): LayoutPreferences {
  return {
    leftPanelWidth: LAYOUT_PANEL_WIDTH_DEFAULT,
    rightPanelWidth: LAYOUT_PANEL_WIDTH_DEFAULT,
    oscDockHeight: LAYOUT_OSC_DOCK_HEIGHT_DEFAULT,
  };
}

export function clampPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return LAYOUT_PANEL_WIDTH_DEFAULT;
  return Math.round(clamp(value, LAYOUT_PANEL_WIDTH_RANGE[0], LAYOUT_PANEL_WIDTH_RANGE[1]));
}

export function clampOscDockHeight(value: number): number {
  if (!Number.isFinite(value)) return LAYOUT_OSC_DOCK_HEIGHT_DEFAULT;
  return Math.round(clamp(value, LAYOUT_OSC_DOCK_HEIGHT_RANGE[0], LAYOUT_OSC_DOCK_HEIGHT_RANGE[1]));
}

function sanitizeLayoutWidth(raw: unknown, legacyCoerce: boolean): number {
  const parsed = coerceNumber(raw, legacyCoerce);
  if (parsed === null) return LAYOUT_PANEL_WIDTH_DEFAULT;
  return clampPanelWidth(parsed);
}

function sanitizeOscDockHeight(raw: unknown, legacyCoerce: boolean): number {
  const parsed = coerceNumber(raw, legacyCoerce);
  if (parsed === null) return LAYOUT_OSC_DOCK_HEIGHT_DEFAULT;
  return clampOscDockHeight(parsed);
}

/**
 * Pure migration & validation for the independent UI layout persistence group.
 * Supports current v1 envelopes and legacy unversioned / v0 flat records;
 * rejects unknown future schema versions or non-object payloads by falling back to defaults.
 */
export function migrateLayoutPreferences(raw: unknown): MigrateLayoutPreferencesResult {
  const defaults = createDefaultLayoutPreferences();
  if (!isPlainRecord(raw)) {
    return {
      preferences: defaults,
      valid: false,
      migrated: false,
      reason: 'Layout preferences payload must be a plain object',
    };
  }
  if (hasForbiddenKeys(raw)) {
    return {
      preferences: defaults,
      valid: false,
      migrated: false,
      reason: 'Rejected prototype-polluting key in layout preferences',
    };
  }

  const version = raw.schemaVersion;
  if (version === LAYOUT_SCHEMA_VERSION) {
    return {
      preferences: {
        leftPanelWidth: sanitizeLayoutWidth(raw.leftPanelWidth, false),
        rightPanelWidth: sanitizeLayoutWidth(raw.rightPanelWidth, false),
        oscDockHeight: sanitizeOscDockHeight(raw.oscDockHeight, false),
      },
      valid: true,
      migrated: false,
      reason: null,
    };
  }

  if (version === undefined || version === 0) {
    const rawLeft = raw.leftPanelWidth !== undefined ? raw.leftPanelWidth : raw.leftWidth;
    const rawRight = raw.rightPanelWidth !== undefined ? raw.rightPanelWidth : raw.rightWidth;
    const rawOsc = raw.oscDockHeight !== undefined ? raw.oscDockHeight : raw.oscHeight;
    if (rawLeft === undefined && rawRight === undefined && rawOsc === undefined) {
      return {
        preferences: defaults,
        valid: false,
        migrated: false,
        reason: 'Legacy layout preferences missing recognized layout dimension fields',
      };
    }
    return {
      preferences: {
        leftPanelWidth: sanitizeLayoutWidth(rawLeft, true),
        rightPanelWidth: sanitizeLayoutWidth(rawRight, true),
        oscDockHeight: sanitizeOscDockHeight(rawOsc, true),
      },
      valid: true,
      migrated: true,
      reason: null,
    };
  }

  return {
    preferences: defaults,
    valid: false,
    migrated: false,
    reason: `Unsupported layout schemaVersion: ${String(version)}`,
  };
}

export function serializeLayoutPreferencesV1(preferences: LayoutPreferences): string {
  const envelope: LayoutPreferencesEnvelopeV1 = {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    leftPanelWidth: clampPanelWidth(preferences.leftPanelWidth),
    rightPanelWidth: clampPanelWidth(preferences.rightPanelWidth),
    oscDockHeight: clampOscDockHeight(preferences.oscDockHeight),
  };
  return JSON.stringify(envelope);
}

export function saveLayoutPreferences(
  preferences: LayoutPreferences,
  storageArg?: StorageLike | null,
): boolean {
  const storage = storageArg === undefined ? getDefaultStorage() : storageArg;
  if (!storage) return false;
  return writeAndVerify(storage, FS01_LAYOUT_STORAGE_KEY, serializeLayoutPreferencesV1(preferences));
}

export function loadLayoutPreferences(storageArg?: StorageLike | null): LoadLayoutPreferencesResult {
  const defaults = createDefaultLayoutPreferences();
  const storage = storageArg === undefined ? getDefaultStorage() : storageArg;
  if (!storage) {
    return {
      preferences: defaults,
      source: 'default',
      migrated: false,
      fallbackReason: 'Storage unavailable',
    };
  }

  const read = safeGetItem(storage, FS01_LAYOUT_STORAGE_KEY);
  if (!read.ok) {
    return {
      preferences: defaults,
      source: 'default',
      migrated: false,
      fallbackReason: read.error,
    };
  }
  if (read.value === null) {
    return {
      preferences: defaults,
      source: 'default',
      migrated: false,
      fallbackReason: null,
    };
  }

  const parsed = parseJsonSafe(read.value);
  if (!parsed.ok) {
    return {
      preferences: defaults,
      source: 'default',
      migrated: false,
      fallbackReason: parsed.error,
    };
  }

  const migrated = migrateLayoutPreferences(parsed.value);
  if (!migrated.valid) {
    return {
      preferences: defaults,
      source: 'default',
      migrated: false,
      fallbackReason: migrated.reason,
    };
  }

  if (migrated.migrated) {
    saveLayoutPreferences(migrated.preferences, storage);
    return {
      preferences: migrated.preferences,
      source: 'migrated',
      migrated: true,
      fallbackReason: null,
    };
  }

  return {
    preferences: migrated.preferences,
    source: 'v1',
    migrated: false,
    fallbackReason: null,
  };
}

/* ==================== THREE-ZONE PANE SPLIT PERSISTENCE ==================== */

export const FS01_PANE_SPLIT_STORAGE_KEY = 'fs01.ui.pane-split.v1' as const;
export const PANE_SPLIT_SCHEMA_VERSION = 1 as const;

/** 左侧列（3D 台架 + 调校/激励工作台）占主工作区宽度的默认百分比与可拖动范围。 */
export const PANE_SPLIT_LEFT_COLUMN_DEFAULT = 54 as const;
/** 下限 44% 保证最小 1280px 窗口下左侧调校工作台仍有约 560px 可用宽度。 */
export const PANE_SPLIT_LEFT_COLUMN_RANGE: readonly [number, number] = Object.freeze([44, 66] as const);

/** 3D 台架区占左侧列高度的默认百分比与可拖动范围。 */
export const PANE_SPLIT_STAGE_ROW_DEFAULT = 52 as const;
/** 下限 32% 保证最小 800px 窗口高度下 3D 台架仍有约 240px 高度。 */
export const PANE_SPLIT_STAGE_ROW_RANGE: readonly [number, number] = Object.freeze([32, 72] as const);

export interface PaneSplitPreferences {
  /** 左侧列宽度占主工作区宽度的百分比。 */
  readonly leftColumnPct: number;
  /** 3D 台架区高度占左侧列高度的百分比。 */
  readonly stageRowPct: number;
  /** 示波器底部状态空间面板是否收纳为标题条。 */
  readonly stateSpaceCollapsed: boolean;
}

export interface PaneSplitEnvelopeV1 {
  readonly schemaVersion: typeof PANE_SPLIT_SCHEMA_VERSION;
  readonly leftColumnPct: number;
  readonly stageRowPct: number;
  readonly stateSpaceCollapsed: boolean;
}

export interface MigratePaneSplitResult {
  readonly preferences: PaneSplitPreferences;
  readonly valid: boolean;
  readonly reason: string | null;
}

export interface LoadPaneSplitResult {
  readonly preferences: PaneSplitPreferences;
  readonly source: 'v1' | 'default';
  readonly fallbackReason: string | null;
}

export function createDefaultPaneSplitPreferences(): PaneSplitPreferences {
  return {
    leftColumnPct: PANE_SPLIT_LEFT_COLUMN_DEFAULT,
    stageRowPct: PANE_SPLIT_STAGE_ROW_DEFAULT,
    stateSpaceCollapsed: false,
  };
}

/** 将分区百分比钳制到 [min, max] 并保留一位小数；非有限值回退到默认值。 */
export function clampPaneSplitPct(
  value: number,
  range: readonly [number, number],
  fallback: number,
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(clamp(value, range[0], range[1]) * 10) / 10;
}

function sanitizePaneSplitPct(
  raw: unknown,
  range: readonly [number, number],
  fallback: number,
): number {
  const parsed = coerceNumber(raw, false);
  if (parsed === null) return fallback;
  return clampPaneSplitPct(parsed, range, fallback);
}

/**
 * 纯校验：仅接受 v1 信封；字段缺失或类型非法时逐字段回退默认值，
 * 非对象 / 原型污染键 / 未知版本整体回退默认值。
 */
export function migratePaneSplitPreferences(raw: unknown): MigratePaneSplitResult {
  const defaults = createDefaultPaneSplitPreferences();
  if (!isPlainRecord(raw)) {
    return {
      preferences: defaults,
      valid: false,
      reason: 'Pane split preferences payload must be a plain object',
    };
  }
  if (hasForbiddenKeys(raw)) {
    return {
      preferences: defaults,
      valid: false,
      reason: 'Rejected prototype-polluting key in pane split preferences',
    };
  }
  if (raw.schemaVersion !== PANE_SPLIT_SCHEMA_VERSION) {
    return {
      preferences: defaults,
      valid: false,
      reason: `Unsupported pane split schemaVersion: ${String(raw.schemaVersion)}`,
    };
  }
  return {
    preferences: {
      leftColumnPct: sanitizePaneSplitPct(
        raw.leftColumnPct,
        PANE_SPLIT_LEFT_COLUMN_RANGE,
        PANE_SPLIT_LEFT_COLUMN_DEFAULT,
      ),
      stageRowPct: sanitizePaneSplitPct(
        raw.stageRowPct,
        PANE_SPLIT_STAGE_ROW_RANGE,
        PANE_SPLIT_STAGE_ROW_DEFAULT,
      ),
      stateSpaceCollapsed: raw.stateSpaceCollapsed === true,
    },
    valid: true,
    reason: null,
  };
}

export function serializePaneSplitV1(preferences: PaneSplitPreferences): string {
  const envelope: PaneSplitEnvelopeV1 = {
    schemaVersion: PANE_SPLIT_SCHEMA_VERSION,
    leftColumnPct: clampPaneSplitPct(
      preferences.leftColumnPct,
      PANE_SPLIT_LEFT_COLUMN_RANGE,
      PANE_SPLIT_LEFT_COLUMN_DEFAULT,
    ),
    stageRowPct: clampPaneSplitPct(
      preferences.stageRowPct,
      PANE_SPLIT_STAGE_ROW_RANGE,
      PANE_SPLIT_STAGE_ROW_DEFAULT,
    ),
    stateSpaceCollapsed: preferences.stateSpaceCollapsed,
  };
  return JSON.stringify(envelope);
}

export function savePaneSplitPreferences(
  preferences: PaneSplitPreferences,
  storageArg?: StorageLike | null,
): boolean {
  const storage = storageArg === undefined ? getDefaultStorage() : storageArg;
  if (!storage) return false;
  return writeAndVerify(storage, FS01_PANE_SPLIT_STORAGE_KEY, serializePaneSplitV1(preferences));
}

export function loadPaneSplitPreferences(storageArg?: StorageLike | null): LoadPaneSplitResult {
  const defaults = createDefaultPaneSplitPreferences();
  const storage = storageArg === undefined ? getDefaultStorage() : storageArg;
  if (!storage) {
    return { preferences: defaults, source: 'default', fallbackReason: 'Storage unavailable' };
  }

  const read = safeGetItem(storage, FS01_PANE_SPLIT_STORAGE_KEY);
  if (!read.ok) {
    return { preferences: defaults, source: 'default', fallbackReason: read.error };
  }
  if (read.value === null) {
    return { preferences: defaults, source: 'default', fallbackReason: null };
  }

  const parsed = parseJsonSafe(read.value);
  if (!parsed.ok) {
    return { preferences: defaults, source: 'default', fallbackReason: parsed.error };
  }

  const migrated = migratePaneSplitPreferences(parsed.value);
  if (!migrated.valid) {
    return { preferences: defaults, source: 'default', fallbackReason: migrated.reason };
  }
  return { preferences: migrated.preferences, source: 'v1', fallbackReason: null };
}
