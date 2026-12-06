import { For, Show, createEffect } from 'solid-js';
import {
  ANTI_ALIASING_MODES,
  FPS_CAP_MODES,
  GEOMETRY_TIERS,
  GRAPHICS_SETTINGS_RANGES,
  GTAO_TIERS,
  SHADOW_RESOLUTIONS,
  type AntiAliasingMode,
  type BuiltinGraphicsPresetTier,
  type FpsCapMode,
  type GeometryTier,
  type GtaoTier,
  type ShadowResolution,
} from '@fs01/protocol';
import { useGraphicsSettings } from '../../domain/workstation';
import { useFocusTrap } from '../hooks/useFocusTrap';

const PRESET_TABS: readonly { id: BuiltinGraphicsPresetTier | 'custom'; label: string }[] = [
  { id: 'performance', label: '性能' },
  { id: 'balanced', label: '均衡' },
  { id: 'high', label: '高画质' },
  { id: 'extreme', label: '极致微距' },
  { id: 'custom', label: '自定义' },
];

const AA_LABELS: Readonly<Record<AntiAliasingMode, string>> = {
  off: '关',
  smaa: 'SMAA',
  msaa_smaa: 'MSAA 4× + SMAA',
};

const GEO_LABELS: Readonly<Record<GeometryTier, string>> = {
  standard: '标准 (16段)',
  highPoly: '高精倒角 (64段 CNC)',
};

const SHADOW_LABELS: Readonly<Record<ShadowResolution, string>> = {
  1024: '1K',
  2048: '2K',
  4096: '4K',
  8192: '8K',
};

const GTAO_LABELS: Readonly<Record<GtaoTier, string>> = {
  off: '关',
  half_16: '半分辨率 16×',
  full_16: '全分辨率 16×',
  full_32: '全分辨率 32×',
};

const FPS_LABELS: Readonly<Record<FpsCapMode, string>> = {
  vsync: 'VSync',
  '60': '60',
  '120': '120',
  '144': '144',
  '240': '240',
  uncapped: '不限',
};

/**
 * Game-style Graphics & Quality Settings Modal (`GraphicsSettingsV1`):
 * Live GPU adapter / backend / FPS / frame-ms telemetry strip + 5 presets +
 * Render Scale, AA, Geometry Tier, Shadow Map 1K-8K, GTAO, Bloom, VSync/FPS Cap.
 */
export function GraphicsSettingsModal() {
  const gfx = useGraphicsSettings();
  let cardRef: HTMLDivElement | undefined;
  let closeBtnRef: HTMLButtonElement | undefined;

  const { handleKeyDown } = useFocusTrap({
    isOpen: () => gfx.panelOpen(),
    getContainer: () => cardRef,
    getInitialFocus: () => closeBtnRef,
  });

  createEffect(() => {
    if (gfx.panelOpen()) {
      gfx.refreshTelemetry();
    }
  });

  const s = () => gfx.settings();
  const tel = () => gfx.telemetry();

  const backendBadgeText = () => {
    const b = gfx.activeBackend();
    if (b === 'webgpu') return 'WebGPU';
    if (b === 'webgl2') return 'WebGL2';
    return 'INIT';
  };

  return (
    <Show when={gfx.panelOpen()}>
      <div
        id="graphicsSettingsModal"
        class="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gfxModalTitle"
        onClick={(e) => {
          if (e.target === e.currentTarget) gfx.setPanelOpen(false);
        }}
        onKeyDown={handleKeyDown}
      >
        <div ref={cardRef} class="gfx-modal">
          <div class="modal-head">
            <div id="gfxModalTitle" class="modal-title">
              <span>⚙</span>
              <span>图形与画质设置 · Graphics Settings</span>
            </div>
            <button
              ref={closeBtnRef}
              id="btnCloseGfx"
              type="button"
              class="pop-close"
              aria-label="关闭图形画质设置"
              onClick={() => gfx.setPanelOpen(false)}
            >
              ✕
            </button>
          </div>

          {/* Live Hardware Telemetry Strip */}
          <div id="gfxTelemetryStrip" class="hw-strip">
            <div class="hw-gpu">
              <span class="hw-gpu-name" title={tel().adapterName}>
                {tel().adapterName || 'GPU Adapter'}
              </span>
              <span class="hw-badge">{backendBadgeText()}</span>
            </div>
            <div class="hw-metrics">
              <span>
                <b id="hwFps">{tel().fps > 0 ? Math.round(tel().fps) : '—'}</b> FPS
              </span>
              <span>
                <b id="hwMs">{tel().cpuFrameMs > 0 ? tel().cpuFrameMs.toFixed(1) : '—'}</b> ms
              </span>
              <span>
                MaxTex <b>{tel().maxTextureDimension2D}</b>
              </span>
            </div>
          </div>

          <div class="modal-body">
            {/* Overall Quality Presets */}
            <div>
              <div style={{ 'font-size': '10.5px', color: 'var(--text-muted)', 'margin-bottom': '5px' }}>
                总画质档位预设
              </div>
              <div id="gfxPresetsBar" class="gfx-presets" role="group" aria-label="总画质预设">
                <For each={PRESET_TABS}>
                  {(tab) => (
                    <button
                      type="button"
                      data-gfx-preset={tab.id}
                      class={s().preset === tab.id ? 'gfx-preset-btn active' : 'gfx-preset-btn'}
                      disabled={tab.id === 'custom' && s().preset !== 'custom'}
                      onClick={() => {
                        if (tab.id !== 'custom') {
                          gfx.setPreset(tab.id);
                        }
                      }}
                    >
                      {tab.label}
                    </button>
                  )}
                </For>
              </div>
            </div>

            {/* Granular Graphics Controls */}
            <div class="gfx-grid">
              {/* Render Scale */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">渲染分辨率倍率</div>
                  <div class="gfx-sub">Render Scale (SSAA)</div>
                </div>
                <div class="range-ctrl">
                  <input
                    id="gfxScaleRange"
                    type="range"
                    min={GRAPHICS_SETTINGS_RANGES.renderScalePct[0]}
                    max={GRAPHICS_SETTINGS_RANGES.renderScalePct[1]}
                    step={5}
                    value={s().renderScalePct}
                    onInput={(e) =>
                      gfx.updateSettings({ renderScalePct: Number(e.currentTarget.value) })}
                  />
                  <span id="gfxScaleVal" class="range-val">
                    {s().renderScalePct}%
                    <Show when={tel().effectiveRenderWidth > 0}>
                      {' · '}
                      {tel().effectiveRenderWidth}×{tel().effectiveRenderHeight}
                    </Show>
                  </span>
                </div>
              </div>

              {/* Anti-Aliasing */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">抗锯齿模式</div>
                  <div class="gfx-sub">Anti-Aliasing Pass</div>
                </div>
                <div class="gfx-seg" role="group" aria-label="抗锯齿模式">
                  <For each={ANTI_ALIASING_MODES}>
                    {(mode) => (
                      <button
                        type="button"
                        data-gfx-aa={mode}
                        class={s().antiAliasing === mode ? 'gfx-opt active' : 'gfx-opt'}
                        onClick={() => gfx.updateSettings({ antiAliasing: mode })}
                      >
                        {AA_LABELS[mode]}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              {/* Geometry Tier */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">机械模型几何精度</div>
                  <div class="gfx-sub">Suspension Tessellation</div>
                </div>
                <div class="gfx-seg" role="group" aria-label="机械模型几何精度">
                  <For each={GEOMETRY_TIERS}>
                    {(tier) => (
                      <button
                        type="button"
                        data-gfx-geo={tier}
                        class={s().geometryTier === tier ? 'gfx-opt active' : 'gfx-opt'}
                        onClick={() => gfx.updateSettings({ geometryTier: tier })}
                      >
                        {GEO_LABELS[tier]}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              {/* Shadow Resolution */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">台架聚光阴影贴图</div>
                  <div class="gfx-sub">4.5m Rig Shadow Map</div>
                </div>
                <div class="gfx-seg" role="group" aria-label="阴影贴图分辨率">
                  <For each={SHADOW_RESOLUTIONS}>
                    {(res) => (
                      <button
                        type="button"
                        data-gfx-shadow={res}
                        class={s().shadowResolution === res ? 'gfx-opt active' : 'gfx-opt'}
                        onClick={() => gfx.updateSettings({ shadowResolution: res })}
                      >
                        {SHADOW_LABELS[res]}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              {/* GTAO Tier */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">环境光遮蔽 (GTAO)</div>
                  <div class="gfx-sub">Ambient Occlusion</div>
                </div>
                <div class="gfx-seg" role="group" aria-label="环境光遮蔽">
                  <For each={GTAO_TIERS}>
                    {(tier) => (
                      <button
                        type="button"
                        data-gfx-gtao={tier}
                        class={s().gtaoTier === tier ? 'gfx-opt active' : 'gfx-opt'}
                        onClick={() => gfx.updateSettings({ gtaoTier: tier })}
                      >
                        {GTAO_LABELS[tier]}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              {/* Bloom Intensity */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">物理泛光 (Bloom)</div>
                  <div class="gfx-sub">红热刹车盘与触底火花</div>
                </div>
                <div class="range-ctrl">
                  <input
                    id="gfxBloomRange"
                    type="range"
                    min={GRAPHICS_SETTINGS_RANGES.bloomIntensity[0]}
                    max={GRAPHICS_SETTINGS_RANGES.bloomIntensity[1]}
                    step={0.05}
                    value={s().bloomIntensity}
                    onInput={(e) =>
                      gfx.updateSettings({ bloomIntensity: Number(e.currentTarget.value) })}
                  />
                  <span id="gfxBloomVal" class="range-val">
                    {Math.round(s().bloomIntensity * 100)}%
                  </span>
                </div>
              </div>

              {/* VSync / FPS Cap */}
              <div class="gfx-row">
                <div>
                  <div class="gfx-label">垂直同步与帧率上限</div>
                  <div class="gfx-sub">VSync / FPS Cap</div>
                </div>
                <div class="gfx-seg" role="group" aria-label="帧率上限">
                  <For each={FPS_CAP_MODES}>
                    {(mode) => (
                      <button
                        type="button"
                        data-gfx-fps={mode}
                        class={s().fpsCap === mode ? 'gfx-opt active' : 'gfx-opt'}
                        onClick={() => gfx.updateSettings({ fpsCap: mode })}
                      >
                        {FPS_LABELS[mode]}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </div>
          </div>

          <div class="modal-foot">
            <span class="modal-hint">
              已启用 maxTextureDimension2D 安全钳制 · 切换几何精度自动零泄漏重建
            </span>
            <div class="modal-actions">
              <button
                id="btnResetGfx"
                type="button"
                class="act-btn"
                onClick={() => gfx.resetDefaults()}
              >
                恢复默认
              </button>
              <button
                id="btnApplyGfx"
                type="button"
                class="btn-primary-sq"
                onClick={() => gfx.setPanelOpen(false)}
              >
                应用并关闭
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
}
