import { hasOwnSafeKey } from './prototype-guard';

export type GraphicsPresetTier = 'performance' | 'balanced' | 'high' | 'extreme' | 'custom';
export type AntiAliasingMode = 'off' | 'smaa' | 'msaa_smaa';
export type GeometryTier = 'standard' | 'highPoly';
export type ShadowResolution = 1024 | 2048 | 4096 | 8192;
export type GtaoTier = 'off' | 'half_16' | 'full_16' | 'full_32';
export type FpsCapMode = 'vsync' | '60' | '120' | '144' | '240' | 'uncapped';

export interface GraphicsSettingsV1 {
  preset: GraphicsPresetTier;
  renderScalePct: number;
  antiAliasing: AntiAliasingMode;
  geometryTier: GeometryTier;
  shadowResolution: ShadowResolution;
  gtaoTier: GtaoTier;
  bloomIntensity: number;
  fpsCap: FpsCapMode;
}

export const GRAPHICS_PRESET_TIERS = Object.freeze([
  'performance',
  'balanced',
  'high',
  'extreme',
  'custom',
] as const satisfies readonly GraphicsPresetTier[]);

export const ANTI_ALIASING_MODES = Object.freeze([
  'off',
  'smaa',
  'msaa_smaa',
] as const satisfies readonly AntiAliasingMode[]);

export const GEOMETRY_TIERS = Object.freeze([
  'standard',
  'highPoly',
] as const satisfies readonly GeometryTier[]);

export const SHADOW_RESOLUTIONS = Object.freeze([
  1024,
  2048,
  4096,
  8192,
] as const satisfies readonly ShadowResolution[]);

export const GTAO_TIERS = Object.freeze([
  'off',
  'half_16',
  'full_16',
  'full_32',
] as const satisfies readonly GtaoTier[]);

export const FPS_CAP_MODES = Object.freeze([
  'vsync',
  '60',
  '120',
  '144',
  '240',
  'uncapped',
] as const satisfies readonly FpsCapMode[]);

export const GRAPHICS_SETTINGS_FIELDS = Object.freeze([
  'preset',
  'renderScalePct',
  'antiAliasing',
  'geometryTier',
  'shadowResolution',
  'gtaoTier',
  'bloomIntensity',
  'fpsCap',
] as const satisfies readonly (keyof GraphicsSettingsV1)[]);

export const GRAPHICS_SETTINGS_RANGES = Object.freeze({
  renderScalePct: Object.freeze([50, 200] as const),
  bloomIntensity: Object.freeze([0, 2] as const),
} as const);

export type BuiltinGraphicsPresetTier = Exclude<GraphicsPresetTier, 'custom'>;

export const GRAPHICS_SETTINGS_PRESETS: Readonly<Record<BuiltinGraphicsPresetTier, Readonly<GraphicsSettingsV1>>> = Object.freeze({
  performance: Object.freeze({
    preset: 'performance',
    renderScalePct: 75,
    antiAliasing: 'off',
    geometryTier: 'standard',
    shadowResolution: 1024,
    gtaoTier: 'off',
    bloomIntensity: 0,
    fpsCap: 'vsync',
  }),
  balanced: Object.freeze({
    preset: 'balanced',
    renderScalePct: 100,
    antiAliasing: 'smaa',
    geometryTier: 'standard',
    shadowResolution: 2048,
    gtaoTier: 'half_16',
    bloomIntensity: 0.6,
    fpsCap: 'vsync',
  }),
  high: Object.freeze({
    preset: 'high',
    renderScalePct: 125,
    antiAliasing: 'msaa_smaa',
    geometryTier: 'highPoly',
    shadowResolution: 4096,
    gtaoTier: 'full_16',
    bloomIntensity: 0.85,
    fpsCap: 'vsync',
  }),
  extreme: Object.freeze({
    preset: 'extreme',
    renderScalePct: 150,
    antiAliasing: 'msaa_smaa',
    geometryTier: 'highPoly',
    shadowResolution: 8192,
    gtaoTier: 'full_32',
    bloomIntensity: 1.0,
    fpsCap: 'vsync',
  }),
});

export const DEFAULT_GRAPHICS_SETTINGS: Readonly<GraphicsSettingsV1> = GRAPHICS_SETTINGS_PRESETS.balanced;

const BUILTIN_PRESET_ORDER: readonly BuiltinGraphicsPresetTier[] = [
  'performance',
  'balanced',
  'high',
  'extreme',
];

export function detectGraphicsPresetTier(
  settings: Omit<GraphicsSettingsV1, 'preset'>,
): GraphicsPresetTier {
  for (const tier of BUILTIN_PRESET_ORDER) {
    const ref = GRAPHICS_SETTINGS_PRESETS[tier];
    if (
      Math.abs(settings.renderScalePct - ref.renderScalePct) <= 1e-6
      && settings.antiAliasing === ref.antiAliasing
      && settings.geometryTier === ref.geometryTier
      && settings.shadowResolution === ref.shadowResolution
      && settings.gtaoTier === ref.gtaoTier
      && Math.abs(settings.bloomIntensity - ref.bloomIntensity) <= 1e-6
      && settings.fpsCap === ref.fpsCap
    ) {
      return tier;
    }
  }
  return 'custom';
}

export function computeFpsCapIntervalMs(fpsCap: FpsCapMode): number {
  if (fpsCap === 'uncapped' || fpsCap === 'vsync') return 0;
  const hz = Number(fpsCap);
  return Number.isFinite(hz) && hz > 0 ? 1000 / hz : 0;
}

export function resolveGraphicsSettings(
  input?: Partial<GraphicsSettingsV1>,
): GraphicsSettingsV1 {
  const baseTier: BuiltinGraphicsPresetTier =
    input?.preset
    && input.preset !== 'custom'
    && hasOwnSafeKey(GRAPHICS_SETTINGS_PRESETS, input.preset)
      ? input.preset
      : 'balanced';
  const base = GRAPHICS_SETTINGS_PRESETS[baseTier];
  const merged = {
    renderScalePct: input?.renderScalePct ?? base.renderScalePct,
    antiAliasing: input?.antiAliasing ?? base.antiAliasing,
    geometryTier: input?.geometryTier ?? base.geometryTier,
    shadowResolution: input?.shadowResolution ?? base.shadowResolution,
    gtaoTier: input?.gtaoTier ?? base.gtaoTier,
    bloomIntensity: input?.bloomIntensity ?? base.bloomIntensity,
    fpsCap: input?.fpsCap ?? base.fpsCap,
  };
  return {
    preset: detectGraphicsPresetTier(merged),
    ...merged,
  };
}
