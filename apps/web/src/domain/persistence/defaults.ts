import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_DISPLAY_PREFERENCES,
  DEFAULT_GRAPHICS_SETTINGS,
  DEFAULT_PLAYBACK_STATE,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  F1_2026_DEFAULT_MECHANISM,
  FS01_APP_VERSION,
  LOAD_UNITS,
  PLAYBACK_RATES,
  QUALITY_PRESETS,
  RENDER_BACKENDS,
  TIRE_COMPOUNDS,
  createDefaultBoundaryConditionV1,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultPlaybackState,
  createDefaultSceneOverlays,
  createDefaultSetupV1,
  createDefaultVehicleSpecV1,
  type LoadUnit,
  type QualityPreset,
  type RenderBackend,
  type SubsystemId,
  type TireCompound,
} from '@fs01/protocol';
import {
  BOUNDARY_NUMERIC_RANGES,
  EXCITATION_ENVELOPE_LIMITS,
  PRODUCT_ENVELOPE_B,
  PRODUCT_ENVELOPE_PATH_RANGES,
  SETUP_NUMERIC_RANGES,
  VEHICLE_NUMERIC_RANGES,
  buildFeasibilityRanges,
  clampToProductEnvelope,
  lockSuspensionGeometryToF12026,
  type BoundaryNumericKey,
  type NumericRangeTuple,
  type SetupNumericKey,
  type VehicleNumericKey,
} from '../machines/envelope';

export const APP_VERSION = FS01_APP_VERSION;
export const STORAGE_SCHEMA_VERSION = 4 as const;

export const STORAGE_KEYS = Object.freeze({
  physicsInput: 'fs01.v011.physics-input',
  sceneOverlays: 'fs01.v011.scene-overlays',
  displayPreferences: 'fs01.v011.display-preferences',
  uiLayout: 'fs01.v011.ui-layout',
  vehiclePresets: 'fs01.v011.vehicle-presets',
  excitationPresets: 'fs01.v011.excitation-presets',
} as const);

export interface UiLayoutPreferencesV1 {
  readonly workspaceMode: 'rig' | 'sweep';
  readonly leftBenchMode: 'setup' | 'excitation';
  readonly oscilloscopeBottomWidgetMode: 'frictionCircles' | 'ggDiagram';
  readonly activeSetupTab: SubsystemId | null;
  readonly activeExcitationTab: 'road' | 'grip' | 'aero' | 'driver' | null;
}

export function createDefaultUiLayoutPreferences(): UiLayoutPreferencesV1 {
  return {
    workspaceMode: 'rig',
    leftBenchMode: 'setup',
    oscilloscopeBottomWidgetMode: 'frictionCircles',
    activeSetupTab: null,
    activeExcitationTab: null,
  };
}

export const DEFAULT_UI_LAYOUT_PREFERENCES: Readonly<UiLayoutPreferencesV1> = Object.freeze(
  createDefaultUiLayoutPreferences(),
);

export const VALID_TIRE_COMPOUNDS = new Set<TireCompound>(TIRE_COMPOUNDS);
export const VALID_UNITS = new Set<LoadUnit>(LOAD_UNITS);
export const VALID_RENDER_BACKENDS = new Set<RenderBackend>(RENDER_BACKENDS);
export const VALID_QUALITY_PRESETS = new Set<QualityPreset>(QUALITY_PRESETS);

export {
  BOUNDARY_NUMERIC_RANGES,
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_DISPLAY_PREFERENCES,
  DEFAULT_GRAPHICS_SETTINGS,
  DEFAULT_PLAYBACK_STATE,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  EXCITATION_ENVELOPE_LIMITS,
  F1_2026_DEFAULT_MECHANISM,
  PLAYBACK_RATES,
  PRODUCT_ENVELOPE_B,
  PRODUCT_ENVELOPE_PATH_RANGES,
  SETUP_NUMERIC_RANGES,
  VEHICLE_NUMERIC_RANGES,
  buildFeasibilityRanges,
  clampToProductEnvelope,
  createDefaultBoundaryConditionV1,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultPlaybackState,
  createDefaultSceneOverlays,
  createDefaultSetupV1,
  createDefaultVehicleSpecV1,
  lockSuspensionGeometryToF12026,
  type BoundaryNumericKey,
  type NumericRangeTuple,
  type SetupNumericKey,
  type VehicleNumericKey,
};
