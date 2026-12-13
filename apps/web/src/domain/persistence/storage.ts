import {
  SUBSYSTEM_IDS,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  hasForbiddenKeys,
  resolveGraphicsSettings,
  validateDisplayPreferences,
  validatePhysicsInput,
  validateSceneOverlays,
  type DisplayPreferencesV1,
  type DriverSpecV1,
  type ExcitationFunctionsV1,
  type PhysicsInputV1,
  type SceneOverlaysV1,
  type SetupV1,
  type SubsystemId,
  type VehicleSpecV1,
  type BoundaryConditionV1,
} from '@fs01/protocol';
import {
  APP_VERSION,
  STORAGE_KEYS,
  STORAGE_SCHEMA_VERSION,
  clampToProductEnvelope,
  createDefaultUiLayoutPreferences,
  type UiLayoutPreferencesV1,
} from './defaults';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PersistenceSection =
  | 'physicsInput'
  | 'sceneOverlays'
  | 'displayPreferences'
  | 'uiLayout';

export interface StorageLoadWarning {
  readonly section: PersistenceSection | 'setupSheet';
  readonly code: 'invalid_json' | 'schema_mismatch' | 'invalid_payload' | 'storage_unavailable';
  readonly message: string;
}

export interface PersistedWorkstationStateV1 {
  readonly physicsInput: PhysicsInputV1;
  readonly sceneOverlays: SceneOverlaysV1;
  readonly displayPreferences: DisplayPreferencesV1;
  readonly uiLayout: UiLayoutPreferencesV1;
}

export interface LoadPersistedStateResult {
  readonly state: PersistedWorkstationStateV1;
  readonly sources: Readonly<Record<PersistenceSection, 'storage' | 'default'>>;
  readonly warnings: readonly StorageLoadWarning[];
  readonly memoryOnly: boolean;
}

export interface SetupSheetEnvelopeV4 {
  readonly schemaVersion: typeof STORAGE_SCHEMA_VERSION;
  readonly appVersion: string;
  readonly exportedAt: string;
  readonly vehicle: VehicleSpecV1;
  readonly setup: SetupV1;
  readonly boundary: BoundaryConditionV1;
  readonly excitation: ExcitationFunctionsV1 | null;
  readonly driver?: DriverSpecV1;
}

export interface ImportSetupSheetResult {
  readonly input: PhysicsInputV1;
  readonly exportedAt: string | null;
}

const SUBSYSTEM_ID_SET = new Set<string>(SUBSYSTEM_IDS);
const EXCITATION_TAB_SET = new Set<string>(['road', 'grip', 'aero', 'driver']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveBrowserStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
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

function validateUiLayout(raw: unknown): UiLayoutPreferencesV1 | null {
  if (!isPlainRecord(raw)) return null;
  const defaults = createDefaultUiLayoutPreferences();
  const workspaceMode =
    raw.workspaceMode === 'rig' || raw.workspaceMode === 'sweep'
      ? raw.workspaceMode
      : defaults.workspaceMode;
  const leftBenchMode =
    raw.leftBenchMode === 'setup' || raw.leftBenchMode === 'excitation'
      ? raw.leftBenchMode
      : defaults.leftBenchMode;
  const oscilloscopeBottomWidgetMode =
    raw.oscilloscopeBottomWidgetMode === 'frictionCircles'
    || raw.oscilloscopeBottomWidgetMode === 'ggDiagram'
      ? raw.oscilloscopeBottomWidgetMode
      : defaults.oscilloscopeBottomWidgetMode;
  const activeSetupTab: SubsystemId | null =
    raw.activeSetupTab === null || raw.activeSetupTab === undefined
      ? null
      : (typeof raw.activeSetupTab === 'string' && SUBSYSTEM_ID_SET.has(raw.activeSetupTab)
          ? (raw.activeSetupTab as SubsystemId)
          : null);
  const activeExcitationTab: UiLayoutPreferencesV1['activeExcitationTab'] =
    raw.activeExcitationTab === null || raw.activeExcitationTab === undefined
      ? null
      : (typeof raw.activeExcitationTab === 'string' && EXCITATION_TAB_SET.has(raw.activeExcitationTab)
          ? (raw.activeExcitationTab as UiLayoutPreferencesV1['activeExcitationTab'])
          : null);

  return {
    workspaceMode,
    leftBenchMode,
    oscilloscopeBottomWidgetMode,
    activeSetupTab,
    activeExcitationTab,
  };
}

export function loadPersistedPhysicsInput(
  storage?: StorageLike | null,
): { readonly value: PhysicsInputV1; readonly source: 'storage' | 'default'; readonly warning: StorageLoadWarning | null } {
  const store = resolveBrowserStorage(storage);
  if (!store) {
    return {
      value: createDefaultPhysicsInputV1(),
      source: 'default',
      warning: null,
    };
  }
  let raw: string | null = null;
  try {
    raw = store.getItem(STORAGE_KEYS.physicsInput);
  } catch {
    return {
      value: createDefaultPhysicsInputV1(),
      source: 'default',
      warning: {
        section: 'physicsInput',
        code: 'storage_unavailable',
        message: 'Unable to read persisted physics input',
      },
    };
  }
  if (raw === null) {
    return { value: createDefaultPhysicsInputV1(), source: 'default', warning: null };
  }
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok) {
    return {
      value: createDefaultPhysicsInputV1(),
      source: 'default',
      warning: { section: 'physicsInput', code: 'invalid_json', message: parsed.error },
    };
  }
  if (!isPlainRecord(parsed.value) || parsed.value.schemaVersion !== STORAGE_SCHEMA_VERSION) {
    return {
      value: createDefaultPhysicsInputV1(),
      source: 'default',
      warning: {
        section: 'physicsInput',
        code: 'schema_mismatch',
        message: `Expected schemaVersion ${STORAGE_SCHEMA_VERSION}`,
      },
    };
  }
  try {
    const validated = validatePhysicsInput(parsed.value.input, 'physicsInput');
    return {
      value: clampToProductEnvelope(validated, { lockSuspensionGeometry: true }),
      source: 'storage',
      warning: null,
    };
  } catch (error) {
    return {
      value: createDefaultPhysicsInputV1(),
      source: 'default',
      warning: {
        section: 'physicsInput',
        code: 'invalid_payload',
        message: error instanceof Error ? error.message : 'Invalid physics input',
      },
    };
  }
}

export function persistPhysicsInput(
  input: Readonly<PhysicsInputV1>,
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  try {
    const validated = validatePhysicsInput(input, 'physicsInput');
    const canonical = clampToProductEnvelope(validated, { lockSuspensionGeometry: true });
    store.setItem(
      STORAGE_KEYS.physicsInput,
      JSON.stringify({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        appVersion: APP_VERSION,
        input: canonical,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadPersistedSceneOverlays(
  storage?: StorageLike | null,
): { readonly value: SceneOverlaysV1; readonly source: 'storage' | 'default'; readonly warning: StorageLoadWarning | null } {
  const store = resolveBrowserStorage(storage);
  if (!store) {
    return { value: createDefaultSceneOverlays(), source: 'default', warning: null };
  }
  let raw: string | null = null;
  try {
    raw = store.getItem(STORAGE_KEYS.sceneOverlays);
  } catch {
    return {
      value: createDefaultSceneOverlays(),
      source: 'default',
      warning: {
        section: 'sceneOverlays',
        code: 'storage_unavailable',
        message: 'Unable to read persisted scene overlays',
      },
    };
  }
  if (raw === null) {
    return { value: createDefaultSceneOverlays(), source: 'default', warning: null };
  }
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok) {
    return {
      value: createDefaultSceneOverlays(),
      source: 'default',
      warning: { section: 'sceneOverlays', code: 'invalid_json', message: parsed.error },
    };
  }
  if (!isPlainRecord(parsed.value) || parsed.value.schemaVersion !== STORAGE_SCHEMA_VERSION) {
    return {
      value: createDefaultSceneOverlays(),
      source: 'default',
      warning: {
        section: 'sceneOverlays',
        code: 'schema_mismatch',
        message: `Expected schemaVersion ${STORAGE_SCHEMA_VERSION}`,
      },
    };
  }
  try {
    const rawOverlays = parsed.value.overlays;
    const normalizedOverlays =
      isPlainRecord(rawOverlays) && !('opaqueWheels' in rawOverlays) && 'opaqueBody' in rawOverlays
        ? { ...rawOverlays, opaqueWheels: createDefaultSceneOverlays().opaqueWheels }
        : rawOverlays;
    const validated = validateSceneOverlays(normalizedOverlays, 'sceneOverlays');
    return { value: { ...validated }, source: 'storage', warning: null };
  } catch (error) {
    return {
      value: createDefaultSceneOverlays(),
      source: 'default',
      warning: {
        section: 'sceneOverlays',
        code: 'invalid_payload',
        message: error instanceof Error ? error.message : 'Invalid scene overlays',
      },
    };
  }
}

export function persistSceneOverlays(
  overlays: Readonly<SceneOverlaysV1>,
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  try {
    const validated = validateSceneOverlays(overlays, 'sceneOverlays');
    store.setItem(
      STORAGE_KEYS.sceneOverlays,
      JSON.stringify({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        overlays: validated,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadPersistedDisplayPreferences(
  storage?: StorageLike | null,
): { readonly value: DisplayPreferencesV1; readonly source: 'storage' | 'default'; readonly warning: StorageLoadWarning | null } {
  const store = resolveBrowserStorage(storage);
  if (!store) {
    return { value: createDefaultDisplayPreferences(), source: 'default', warning: null };
  }
  let raw: string | null = null;
  try {
    raw = store.getItem(STORAGE_KEYS.displayPreferences);
  } catch {
    return {
      value: createDefaultDisplayPreferences(),
      source: 'default',
      warning: {
        section: 'displayPreferences',
        code: 'storage_unavailable',
        message: 'Unable to read persisted display preferences',
      },
    };
  }
  if (raw === null) {
    return { value: createDefaultDisplayPreferences(), source: 'default', warning: null };
  }
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok) {
    return {
      value: createDefaultDisplayPreferences(),
      source: 'default',
      warning: { section: 'displayPreferences', code: 'invalid_json', message: parsed.error },
    };
  }
  if (!isPlainRecord(parsed.value) || parsed.value.schemaVersion !== STORAGE_SCHEMA_VERSION) {
    return {
      value: createDefaultDisplayPreferences(),
      source: 'default',
      warning: {
        section: 'displayPreferences',
        code: 'schema_mismatch',
        message: `Expected schemaVersion ${STORAGE_SCHEMA_VERSION}`,
      },
    };
  }
  try {
    const validated = validateDisplayPreferences(
      parsed.value.preferences,
      'displayPreferences',
    );
    return {
      value: {
        ...validated,
        graphics: resolveGraphicsSettings(validated.graphics),
      },
      source: 'storage',
      warning: null,
    };
  } catch (error) {
    return {
      value: createDefaultDisplayPreferences(),
      source: 'default',
      warning: {
        section: 'displayPreferences',
        code: 'invalid_payload',
        message: error instanceof Error ? error.message : 'Invalid display preferences',
      },
    };
  }
}

export function persistDisplayPreferences(
  preferences: Readonly<DisplayPreferencesV1>,
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  try {
    const validated = validateDisplayPreferences(preferences, 'displayPreferences');
    store.setItem(
      STORAGE_KEYS.displayPreferences,
      JSON.stringify({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        appVersion: APP_VERSION,
        preferences: {
          ...validated,
          graphics: resolveGraphicsSettings(validated.graphics),
        },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadPersistedUiLayout(
  storage?: StorageLike | null,
): { readonly value: UiLayoutPreferencesV1; readonly source: 'storage' | 'default'; readonly warning: StorageLoadWarning | null } {
  const store = resolveBrowserStorage(storage);
  if (!store) {
    return { value: createDefaultUiLayoutPreferences(), source: 'default', warning: null };
  }
  let raw: string | null = null;
  try {
    raw = store.getItem(STORAGE_KEYS.uiLayout);
  } catch {
    return {
      value: createDefaultUiLayoutPreferences(),
      source: 'default',
      warning: {
        section: 'uiLayout',
        code: 'storage_unavailable',
        message: 'Unable to read persisted UI layout',
      },
    };
  }
  if (raw === null) {
    return { value: createDefaultUiLayoutPreferences(), source: 'default', warning: null };
  }
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok) {
    return {
      value: createDefaultUiLayoutPreferences(),
      source: 'default',
      warning: { section: 'uiLayout', code: 'invalid_json', message: parsed.error },
    };
  }
  if (!isPlainRecord(parsed.value) || parsed.value.schemaVersion !== STORAGE_SCHEMA_VERSION) {
    return {
      value: createDefaultUiLayoutPreferences(),
      source: 'default',
      warning: {
        section: 'uiLayout',
        code: 'schema_mismatch',
        message: `Expected schemaVersion ${STORAGE_SCHEMA_VERSION}`,
      },
    };
  }
  const layout = validateUiLayout(parsed.value.layout);
  if (!layout) {
    return {
      value: createDefaultUiLayoutPreferences(),
      source: 'default',
      warning: {
        section: 'uiLayout',
        code: 'invalid_payload',
        message: 'Invalid UI layout payload',
      },
    };
  }
  return { value: layout, source: 'storage', warning: null };
}

export function persistUiLayout(
  layout: Readonly<UiLayoutPreferencesV1>,
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  try {
    store.setItem(
      STORAGE_KEYS.uiLayout,
      JSON.stringify({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        layout,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadPersistedWorkstationState(
  storage?: StorageLike | null,
): LoadPersistedStateResult {
  const store = resolveBrowserStorage(storage);
  const phys = loadPersistedPhysicsInput(store);
  const ov = loadPersistedSceneOverlays(store);
  const disp = loadPersistedDisplayPreferences(store);
  const ui = loadPersistedUiLayout(store);

  const warnings: StorageLoadWarning[] = [];
  if (phys.warning) warnings.push(phys.warning);
  if (ov.warning) warnings.push(ov.warning);
  if (disp.warning) warnings.push(disp.warning);
  if (ui.warning) warnings.push(ui.warning);

  return {
    state: {
      physicsInput: phys.value,
      sceneOverlays: ov.value,
      displayPreferences: disp.value,
      uiLayout: ui.value,
    },
    sources: {
      physicsInput: phys.source,
      sceneOverlays: ov.source,
      displayPreferences: disp.source,
      uiLayout: ui.source,
    },
    warnings,
    memoryOnly: store === null,
  };
}

export function persistWorkstationState(
  state: Partial<PersistedWorkstationStateV1>,
  storage?: StorageLike | null,
): boolean {
  let ok = true;
  if (state.physicsInput !== undefined) {
    ok = persistPhysicsInput(state.physicsInput, storage) && ok;
  }
  if (state.sceneOverlays !== undefined) {
    ok = persistSceneOverlays(state.sceneOverlays, storage) && ok;
  }
  if (state.displayPreferences !== undefined) {
    ok = persistDisplayPreferences(state.displayPreferences, storage) && ok;
  }
  if (state.uiLayout !== undefined) {
    ok = persistUiLayout(state.uiLayout, storage) && ok;
  }
  return ok;
}

export function exportSetupSheetJson(
  input: Readonly<PhysicsInputV1>,
  exportedAt = new Date().toISOString(),
): string {
  const validated = validatePhysicsInput(input, 'setupSheet');
  const canonical = clampToProductEnvelope(validated, { lockSuspensionGeometry: true });
  const envelope: SetupSheetEnvelopeV4 = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    appVersion: APP_VERSION,
    exportedAt,
    vehicle: canonical.vehicle,
    setup: canonical.setup,
    boundary: canonical.boundary,
    excitation: canonical.excitation,
    ...(canonical.driver ? { driver: canonical.driver } : {}),
  };
  return JSON.stringify(envelope, null, 2);
}

export function importSetupSheetJson(rawJson: string): ImportSetupSheetResult {
  const parsed = parseJsonSafe(rawJson);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  if (!isPlainRecord(parsed.value)) {
    throw new Error('Setup sheet root must be a JSON object');
  }
  if (parsed.value.schemaVersion !== STORAGE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported setup sheet schemaVersion: expected ${STORAGE_SCHEMA_VERSION}`,
    );
  }
  const candidate: unknown = {
    vehicle: parsed.value.vehicle,
    setup: parsed.value.setup,
    boundary: parsed.value.boundary,
    excitation: parsed.value.excitation ?? null,
    ...(parsed.value.driver !== undefined ? { driver: parsed.value.driver } : {}),
  };
  const validated = validatePhysicsInput(candidate, 'setupSheet');
  const clamped = clampToProductEnvelope(validated, { lockSuspensionGeometry: true });
  const exportedAt =
    typeof parsed.value.exportedAt === 'string' && parsed.value.exportedAt.length > 0
      ? parsed.value.exportedAt
      : null;
  return {
    input: clamped,
    exportedAt,
  };
}
