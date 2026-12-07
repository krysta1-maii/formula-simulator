import { For, Show, onCleanup, onMount } from 'solid-js';
import { SUBSYSTEM_REGISTRY } from '@fs01/protocol';
import type { CameraPresetName } from '@fs01/renderer';
import {
  useExcitationTabs,
  useGraphicsSettings,
  usePhysicsEpisode,
  useRigViewport,
  useSetupTabs,
  useTimelineTransport,
  useViewportObserver,
  useWorkstation,
} from '../../domain/workstation';
import { TimelineTransportBar } from './TimelineTransportBar';

interface CameraOption {
  readonly id: CameraPresetName;
  readonly label: string;
}

const COMPACT_CAMERA_PRESETS: readonly CameraOption[] = [
  { id: 'threeQuarter', label: '整车3/4' },
  { id: 'front', label: '前视' },
  { id: 'side', label: '侧视' },
  { id: 'top', label: '俯视' },
  { id: 'inspectSteering', label: '前悬微距' },
  { id: 'inspectArbRear', label: '后悬微距' },
];

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 100 ? 100 : v;
}

export interface ViewportRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Converts viewport-window pointer coordinates `(clientX, clientY)` into canvas-local CSS pixel
 * coordinates `(x, y)` relative to the rendered viewport rectangle (`VIEW-01`).
 */
export function clientToViewportLocalCoords(
  clientX: number,
  clientY: number,
  rect: ViewportRectLike | null | undefined,
): { readonly x: number; readonly y: number } | null {
  if (
    !rect ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }
  return {
    x: clientX - rect.left,
    y: clientY - rect.top,
  };
}

/**
 * Top-Left 3D Dynamic Rolling-Drum & 7-Post Rig Stage Pane:
 * - Mounts single 3D rig renderer canvas with 17-OBB hover highlight & click-to-open-tab
 * - Top-left paired floating buttons: `[ⓘ 车辆摘要]` & `[👁 图层与标注]`
 * - Compact camera view switcher + minimal telemetry stamp
 */
export function RigStagePane() {
  const store = useWorkstation();
  const rig = useRigViewport();
  const observer = useViewportObserver();
  const episode = usePhysicsEpisode();
  const transport = useTimelineTransport();
  const setupTabs = useSetupTabs();
  const excTabs = useExcitationTabs();
  const gfx = useGraphicsSettings();

  let viewportEl: HTMLDivElement | undefined;
  let pointerDownPos: { x: number; y: number } | null = null;

  onMount(() => {
    if (viewportEl) {
      void rig.mountViewport(viewportEl);
    }
    onCleanup(() => {
      rig.unmountViewport();
    });
  });

  const resolveViewportLocalCoords = (e: PointerEvent): { readonly x: number; readonly y: number } | null => {
    const container = viewportEl ?? (e.currentTarget as HTMLElement | null);
    if (!container) return null;
    const canvas = typeof container.querySelector === 'function' ? container.querySelector('canvas') : null;
    const canvasRect = canvas && typeof canvas.getBoundingClientRect === 'function'
      ? canvas.getBoundingClientRect()
      : null;
    const rect = canvasRect && canvasRect.width > 0 && canvasRect.height > 0
      ? canvasRect
      : typeof container.getBoundingClientRect === 'function'
        ? container.getBoundingClientRect()
        : null;
    return clientToViewportLocalCoords(e.clientX, e.clientY, rect);
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (e.buttons !== 0) {
      if (rig.hoveredSubsystem() !== null) {
        rig.clearHover();
      }
      return;
    }
    const local = resolveViewportLocalCoords(e);
    if (!local) return;
    rig.hoverAt(local.x, local.y);
  };

  const handlePointerDown = (e: PointerEvent) => {
    if (e.button === 0 && !e.shiftKey) {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    }
  };

  const handlePointerUp = (e: PointerEvent) => {
    if (e.button !== 0 || !pointerDownPos) return;
    const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
    pointerDownPos = null;
    // Treat short stationary click (not orbit drag) as a 17-OBB subsystem pick.
    if (dist < 5) {
      const local = resolveViewportLocalCoords(e);
      if (!local) return;
      const picked = rig.pickAt(local.x, local.y);
      if (picked) {
        setupTabs.openTab(picked);
        store.setLeftBenchMode('setup');
      }
    }
  };

  const handlePointerCancel = () => {
    pointerDownPos = null;
  };

  const summary = () => setupTabs.vehicleSummary();
  const spec = () => setupTabs.spec();
  const layers = () => rig.overlayVisibility();
  const hoveredMeta = () => {
    const id = rig.hoveredSubsystem();
    return id ? SUBSYSTEM_REGISTRY[id] : null;
  };
  const visibleHoveredMeta = () => (layers().showLabels ? hoveredMeta() : null);
  const activePresetName = () => {
    const id = setupTabs.activePresetId();
    return setupTabs.presets().find((p) => p.id === id)?.name ?? '自定义调校';
  };
  const modifiedNames = () => {
    const mods = summary().modifiedSubsystems;
    if (mods.length === 0) return '原厂基线 (0 项改动)';
    return mods.map((id) => SUBSYSTEM_REGISTRY[id].shortLabelZh).join(' · ');
  };

  const focusedTrackLabel = () => {
    const tracks = episode.tracks();
    if (tracks.length < 2) return null;
    const focusId = transport.focusTrackId();
    return tracks.find((t) => t.id === focusId)?.label ?? tracks[0]?.label ?? null;
  };

  return (
    <div id="rigStagePane" class="rig-stage-pane">
      <div class="rig-stage-canvas-area">
      {/* Top-Left Paired Floating Controls */}
      <div class="rig-tl-controls">
        <button
          id="btnSummaryPop"
          type="button"
          class={rig.vehicleSummaryOpen() ? 'hud-btn open' : 'hud-btn'}
          aria-expanded={rig.vehicleSummaryOpen()}
          onClick={() => rig.toggleVehicleSummary()}
        >
          ⓘ 车辆摘要
        </button>
        <button
          id="btnLayersPop"
          type="button"
          class={rig.layersPopoverOpen() ? 'hud-btn open' : 'hud-btn'}
          aria-expanded={rig.layersPopoverOpen()}
          onClick={() => rig.toggleLayersPopover()}
        >
          👁 图层与标注
        </button>
      </div>

      {/* Popover 1: Vehicle Summary */}
      <Show when={rig.vehicleSummaryOpen()}>
        <div id="summaryPopover" class="rig-popover" role="region" aria-label="整车静态体检与改装摘要">
          <div class="pop-head">
            <span class="pop-head-title">整车静态摘要 · {activePresetName()}</span>
            <button
              type="button"
              class="pop-close"
              aria-label="关闭车辆摘要"
              onClick={() => rig.setVehicleSummaryOpen(false)}
            >
              ✕
            </button>
          </div>
          <div class="pop-body">
            <div class="kv-grid">
              <div class="kv-cell">
                <div class="kv-k">整备总重 (含油)</div>
                <div class="kv-v" id="summaryTotalMass">
                  {summary().totalMassKg.toFixed(1)} kg
                </div>
              </div>
              <div class="kv-cell">
                <div class="kv-k">轴距 / 轮距 (F/R)</div>
                <div class="kv-v">
                  {Math.round(spec().wheelbase * 1000)} / {Math.round(spec().trackFront * 1000)}/{Math.round(spec().trackRear * 1000)} mm
                </div>
              </div>
              <div class="kv-cell">
                <div class="kv-k">固有频率 (升沉/俯仰)</div>
                <div class="kv-v" id="summaryModalFreq">
                  {summary().frequenciesHz.heave.toFixed(2)} / {summary().frequenciesHz.pitch.toFixed(2)} Hz
                </div>
              </div>
              <div class="kv-cell">
                <div class="kv-k">侧倾固有频率</div>
                <div class="kv-v">{summary().frequenciesHz.roll.toFixed(2)} Hz</div>
              </div>
              <div class="kv-cell">
                <div class="kv-k">静态车高 F / R</div>
                <div class="kv-v">
                  {summary().staticRideHeightMm.front.toFixed(1)} / {summary().staticRideHeightMm.rear.toFixed(1)} mm
                </div>
              </div>
              <div class="kv-cell">
                <div class="kv-k">限位余量 F / R</div>
                <div class="kv-v">
                  {summary().bumpStopGapMm.front.toFixed(1)} / {summary().bumpStopGapMm.rear.toFixed(1)} mm
                </div>
              </div>
            </div>

            <div class="balance-group">
              <div class="balance-row">
                <span class="balance-label">静载配重</span>
                <div class="balance-track">
                  <div class="balance-fill" style={{ width: `${clampPct(summary().frontWeightPct).toFixed(1)}%` }} />
                </div>
                <span class="mono balance-val">{summary().frontWeightPct.toFixed(1)}% F</span>
              </div>
              <div class="balance-row">
                <span class="balance-label">侧倾刚度</span>
                <div class="balance-track">
                  <div class="balance-fill" style={{ width: `${clampPct(summary().frontRollStiffnessPct).toFixed(1)}%` }} />
                </div>
                <span class="mono balance-val">{summary().frontRollStiffnessPct.toFixed(1)}% F</span>
              </div>
              <div class="balance-row">
                <span class="balance-label">气动 CoP</span>
                <div class="balance-track">
                  <div class="balance-fill" style={{ width: `${clampPct(summary().aeroBalancePct).toFixed(1)}%` }} />
                </div>
                <span class="mono balance-val">{summary().aeroBalancePct.toFixed(1)}% F</span>
              </div>
            </div>

            <div class="summary-mods-row">
              <span>已覆写子系统</span>
              <span class="mono summary-mods-list" title={modifiedNames()}>
                {modifiedNames()}
              </span>
            </div>
          </div>
        </div>
      </Show>

      {/* Popover 2: Visualization Layers & Annotations */}
      <Show when={rig.layersPopoverOpen()}>
        <div id="layersPopover" class="rig-popover layers-pop" role="region" aria-label="图层与空间标注控制">
          <div class="pop-head">
            <span class="pop-head-title">图层、车身透视与空间标注</span>
            <button
              type="button"
              class="pop-close"
              aria-label="关闭图层与标注"
              onClick={() => rig.setLayersPopoverOpen(false)}
            >
              ✕
            </button>
          </div>
          <div class="pop-body" id="layerCheckList">
            <button
              type="button"
              class="layer-row"
              data-layer="opaqueBody"
              aria-pressed={layers().opaqueBody}
              title="取消勾选即切换为 X 光半透明车身透视（快捷键 X），可独立观察车内悬挂机构"
              onClick={() => observer.setOpaqueBody(!layers().opaqueBody)}
            >
              <span class="layer-row-left">
                <span
                  class="layer-swatch"
                  style={{
                    background: layers().opaqueBody ? '#D8DCE2' : 'rgba(96, 168, 255, 0.35)',
                    'border-color': layers().opaqueBody ? 'var(--border-strong)' : '#60A8FF',
                  }}
                />
                渲染不透明车身轮廓 (关=X光透视)
              </span>
              <span class={layers().opaqueBody ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="elasticLayer"
              aria-pressed={layers().elasticLayer}
              onClick={() => rig.setForceLayers({ elasticLayer: !layers().elasticLayer })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: 'var(--amber)' }} />
                ① 弹性与阻尼储能件层 (扭杆/ARB)
              </span>
              <span class={layers().elasticLayer ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="linkageLayer"
              aria-pressed={layers().linkageLayer}
              onClick={() => rig.setForceLayers({ linkageLayer: !layers().linkageLayer })}
            >
              <span class="layer-row-left">
                <span
                  class="layer-swatch"
                  style={{ background: 'linear-gradient(135deg, var(--crimson) 50%, var(--cobalt) 50%)' }}
                />
                ② 悬挂六杆拉压传力层 (红压/蓝拉)
              </span>
              <span class={layers().linkageLayer ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="showLabels"
              aria-pressed={layers().showLabels}
              onClick={() => rig.setOverlayVisibility({ showLabels: !layers().showLabels })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: '#9EA3AC' }} />
                17-OBB 部件拾取名称标签
              </span>
              <span class={layers().showLabels ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="showLoads"
              aria-pressed={layers().showLoads}
              onClick={() => rig.setOverlayVisibility({ showLoads: !layers().showLoads })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: '#E6E7EA' }} />
                四轮法向载荷 Fz 矢量
              </span>
              <span class={layers().showLoads ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="showTireForces"
              aria-pressed={layers().showTireForces}
              onClick={() => rig.setOverlayVisibility({ showTireForces: !layers().showTireForces })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: 'var(--crimson)' }} />
                轮胎切向力 Fx / Fy 矢量
              </span>
              <span class={layers().showTireForces ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="showCG"
              aria-pressed={layers().showCG}
              onClick={() => rig.setOverlayVisibility({ showCG: !layers().showCG })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: 'var(--amber)' }} />
                整车质心 CG 坐标标
              </span>
              <span class={layers().showCG ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="showAeroCoP"
              aria-pressed={layers().showAeroCoP}
              onClick={() => rig.setOverlayVisibility({ showAeroCoP: !layers().showAeroCoP })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: 'var(--cobalt)' }} />
                气动压力中心 CoP 标
              </span>
              <span class={layers().showAeroCoP ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>

            <button
              type="button"
              class="layer-row"
              data-layer="showAeroFlow"
              aria-pressed={layers().showAeroFlow}
              onClick={() => rig.setOverlayVisibility({ showAeroFlow: !layers().showAeroFlow })}
            >
              <span class="layer-row-left">
                <span class="layer-swatch" style={{ background: 'var(--steel)' }} />
                风洞气动流线丝带
              </span>
              <span class={layers().showAeroFlow ? 'sq-check checked' : 'sq-check'}>✓</span>
            </button>
          </div>
        </div>
      </Show>

      {/* Top-Right Hover Pick HUD */}
      <div
        id="rigPickHud"
        class={visibleHoveredMeta() ? 'rig-pick-hud mono active' : 'rig-pick-hud mono'}
        title="17-OBB 解析拾取：单击车体部件可直接开启左下对应子系统调校标签"
      >
        <Show
          when={visibleHoveredMeta()}
          fallback={<span class="rig-pick-idle">拾取就绪</span>}
        >
          {(meta) => (
            <span>
              [{meta().code}] {meta().labelZh} · 点击展开调校
            </span>
          )}
        </Show>
      </div>

      {/* Frozen-at-flag badge */}
      <Show when={rig.frozenAtFlag()}>
        {(flag) => (
          <button
            type="button"
            class="rig-frozen-pill mono"
            title="点击解除事件定格"
            onClick={() => rig.freezeAtFlag(null)}
          >
            <span>
              {flag().label.trim().startsWith(flag().symbol.trim())
                ? flag().label.trim()
                : `${flag().symbol} ${flag().label}`.trim()}{' '}
              @ t={flag().timeSec.toFixed(2)}s
            </span>
            <span>✕</span>
          </button>
        )}
      </Show>

      {/* Boot Error Banner (if any) */}
      <Show when={store.bootError()}>
        {(err) => (
          <div class="rig-boot-error" role="alert">
            内核初始化失败：{err()}
          </div>
        )}
      </Show>

      {/* 3D Viewport Mount Point (kept empty of Solid children so Solid never clears renderer.domElement) */}
      <div
        id="viewport"
        ref={viewportEl}
        class="rig-viewport"
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={() => rig.clearHover()}
      />
      <Show when={!rig.mounted()}>
        <div class="rig-stage-fallback">
          <span class="rig-stage-fallback-code">FS-01 · 3D ROLLING-DRUM & 7-POST RIG STAGE</span>
          <span class="rig-stage-fallback-sub">
            {gfx.activeBackend().toUpperCase()} · 17-OBB PICKING READY
          </span>
        </div>
      </Show>

      {/* Bottom-Left Minimal Telemetry Stamp */}
      <div class="rig-bl-stamp">
        <span>
          t = <b id="rigStampT">{transport.cursorTimeS().toFixed(2)} s</b>
        </span>
        <span>
          v0 = <b id="rigStampV">{excTabs.condition().speedKph.toFixed(0)} km/h</b>
        </span>
        <Show
          when={focusedTrackLabel()}
          fallback={<span class="rig-bl-subtitle">SE(2) 滚动转鼓 + 七柱台架</span>}
        >
          {(label) => <span class="rig-bl-subtitle">3D 聚焦 · {label()}</span>}
        </Show>
      </div>

      {/* Bottom-Right Compact Camera Switcher */}
      <div class="rig-cam-bar" role="group" aria-label="台架相机视角切换">
        <For each={COMPACT_CAMERA_PRESETS}>
          {(cam, idx) => (
            <button
              type="button"
              data-cam={cam.id}
              class={rig.cameraPreset() === cam.id ? 'cam-btn active' : 'cam-btn'}
              title={`${cam.label}视角（快捷键 ${idx() + 1}）`}
              onClick={() => observer.setCameraPreset(cam.id)}
            >
              {cam.label}
            </button>
          )}
        </For>
        <button
          id="btnCamProjection"
          type="button"
          class={rig.cameraProjection() === 'orthographic' ? 'cam-btn active' : 'cam-btn'}
          title="切换相机投影方式：透视投影 / 正交投影"
          aria-label="切换相机投影方式：透视投影 / 正交投影"
          onClick={() =>
            observer.setCameraProjection(
              rig.cameraProjection() === 'perspective' ? 'orthographic' : 'perspective',
            )}
        >
          {rig.cameraProjection() === 'orthographic' ? '正交' : '透视'}
        </button>
      </div>
      </div>

      {/* Docked Standalone v0.10.0 Timeline Transport Bar */}
      <TimelineTransportBar />
    </div>
  );
}
