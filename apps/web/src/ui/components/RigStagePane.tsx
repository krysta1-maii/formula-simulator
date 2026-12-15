import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import {
  CAMERA_ANCHOR_SPECS,
  MACRO_CAMERA_ANCHOR_IDS,
  STANDARD_CAMERA_ANCHOR_IDS,
  SUBSYSTEM_REGISTRY,
  deriveVehicleDimensions,
  type CameraAnchorAlignmentState,
  type CameraAnchorId,
  type SceneOverlaysV1,
} from '@fs01/protocol';
import {
  resolveStoreSourceMode,
  useCamera,
  useExcitationTabs,
  usePhysics,
  usePlayback,
  useSceneOverlays,
  useSetupTabs,
  useViewport,
  useWorkstation,
} from '../../domain/workstation';
import { LoadingSpinner } from './LoadingSpinner';
import { TimelineTransportBar } from './TimelineTransportBar';
import { createEscapeDismissHandler } from './TopInstrumentBar';
import { jumpToParameterPath } from './param-metadata';
import { formatViolationUnit, resolveViolationJumpTargets, type ViolationJumpTarget } from './viewport-labels';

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

export function clientToViewportLocalCoords(
  clientX: number,
  clientY: number,
  rect: ViewportRectLike | null | undefined,
): { readonly x: number; readonly y: number } | null {
  if (
    !rect
    || !Number.isFinite(clientX)
    || !Number.isFinite(clientY)
    || !Number.isFinite(rect.left)
    || !Number.isFinite(rect.top)
    || !Number.isFinite(rect.width)
    || !Number.isFinite(rect.height)
    || rect.width <= 0
    || rect.height <= 0
  ) {
    return null;
  }
  return {
    x: clientX - rect.left,
    y: clientY - rect.top,
  };
}

interface OverlayRowSpec {
  readonly key: keyof SceneOverlaysV1;
  readonly label: string;
  readonly title?: string;
  readonly swatchBg: (active: boolean) => string;
  readonly swatchBorder?: (active: boolean) => string;
}

const OVERLAY_ROWS: readonly OverlayRowSpec[] = Object.freeze([
  {
    key: 'opaqueBody',
    label: '渲染不透明车身轮廓 (关=X光透视)',
    title: '取消勾选即切换为 X 光半透明车身透视（快捷键 X），仅改变图层绝不移动镜头',
    swatchBg: (on) => (on ? '#D8DCE2' : 'rgba(96, 168, 255, 0.35)'),
    swatchBorder: (on) => (on ? 'var(--border-strong)' : '#60A8FF'),
  },
  {
    key: 'opaqueWheels',
    label: '渲染不透明车轮与刹车 (关=X光透视)',
    title: '取消勾选即切换轮胎、轮辋/轮毂与刹车系统为 X 光半透明透视（快捷键 W），保留立柱本体与悬架连杆实体，仅改变图层绝不移动镜头',
    swatchBg: (on) => (on ? '#4A515D' : 'rgba(96, 168, 255, 0.35)'),
    swatchBorder: (on) => (on ? 'var(--border-strong)' : '#60A8FF'),
  },
  {
    key: 'elasticLayer',
    label: '① 弹性与阻尼储能件层 (扭杆/ARB)',
    swatchBg: () => 'var(--amber)',
  },
  {
    key: 'linkageLayer',
    label: '② 悬挂六杆拉压传力层 (红压/蓝拉)',
    swatchBg: () => 'linear-gradient(135deg, var(--crimson) 50%, var(--cobalt) 50%)',
  },
  {
    key: 'showLabels',
    label: '17-OBB 部件拾取名称标签',
    swatchBg: () => '#9EA3AC',
  },
  {
    key: 'showLoads',
    label: '四轮法向载荷 Fz 矢量',
    swatchBg: () => '#E6E7EA',
  },
  {
    key: 'showTireForces',
    label: '轮胎切向力 Fx / Fy 矢量',
    swatchBg: () => 'var(--crimson)',
  },
  {
    key: 'showCG',
    label: '整车质心 CG 坐标标',
    swatchBg: () => 'var(--amber)',
  },
  {
    key: 'showAeroCoP',
    label: '气动压力中心 CoP 标',
    swatchBg: () => 'var(--cobalt)',
  },
  {
    key: 'showAeroFlow',
    label: '风洞气动流线丝带',
    swatchBg: () => 'var(--steel)',
  },
]);

export function RigStagePane() {
  const store = useWorkstation();
  const physics = usePhysics();
  const playback = usePlayback();
  const camera = useCamera();
  const overlays = useSceneOverlays();
  const viewport = useViewport();
  const setupTabs = useSetupTabs();
  const excTabs = useExcitationTabs();

  const [macroMenuOpen, setMacroMenuOpen] = createSignal(false);
  const [macroMaxHeightPx, setMacroMaxHeightPx] = createSignal<number | null>(null);
  const [bootErrorEl, setBootErrorEl] = createSignal<HTMLDivElement | null>(null);
  const [bootErrorClearancePx, setBootErrorClearancePx] = createSignal<number | null>(null);
  let canvasAreaEl: HTMLDivElement | undefined;
  let viewportEl: HTMLDivElement | undefined;
  let macroWrapRef: HTMLDivElement | undefined;
  let pointerDownPos: { x: number; y: number } | null = null;

  onMount(() => {
    if (viewportEl) {
      void viewport.mountViewport(viewportEl);
    }
    onCleanup(() => {
      viewport.unmountViewport();
    });
  });

  const isSuspended = () => resolveStoreSourceMode(store) === 'live-suspended';

  const isPresenting = () => viewport.presenting();

  const isUnderlayInert = () => isSuspended() || !isPresenting();
  const isPresentationFailed = () => viewport.presentationState() === 'failed';
  const hasStageError = () => store.bootError() !== null || isPresentationFailed();
  const stageErrorMessage = () =>
    store.bootError() ?? (isPresentationFailed() ? '3D 台架渲染初始化失败' : null);
  const hasBootErrorBanner = () => Boolean(stageErrorMessage());
  const isSuspendedOpaqueBackdrop = () => !isPresenting();
  const canRetryPresentation = () => isPresentationFailed();

  const showStageFallback = () => {
    const state = viewport.presentationState();
    const cause = viewport.presentationCause();
    const unveiling = viewport.presentationUnveiling();
    return (
      state === 'booting'
      || (state === 'failed' && !isSuspended())
      || (state === 'preparing' && cause !== 'activate' && !unveiling)
    );
  };

  const toggleMacroMenu = () => {
    const next = !macroMenuOpen();
    if (next) {
      if (viewport.vehicleSummaryOpen()) {
        viewport.setVehicleSummaryOpen(false);
      }
      if (viewport.layersPopoverOpen()) {
        viewport.setLayersPopoverOpen(false);
      }
    }
    setMacroMenuOpen(next);
  };

  createEffect(() => {
    if ((store.workspaceMode() !== 'rig' || !isPresenting()) && macroMenuOpen()) {
      setMacroMenuOpen(false);
    }
  });

  createEffect(() => {
    if ((viewport.vehicleSummaryOpen() || viewport.layersPopoverOpen()) && macroMenuOpen()) {
      setMacroMenuOpen(false);
    }
  });

  createEffect(() => {
    const suspended = isSuspended();
    const message = stageErrorMessage();
    if (!suspended || !message) {
      setBootErrorClearancePx(null);
      return;
    }
    const el = bootErrorEl();
    if (!el) {
      setBootErrorClearancePx(null);
      return;
    }
    const syncBootErrorClearance = () => {
      const elRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      const canvasRect =
        canvasAreaEl && typeof canvasAreaEl.getBoundingClientRect === 'function'
          ? canvasAreaEl.getBoundingClientRect()
          : null;
      const rectHeight = elRect && Number.isFinite(elRect.height) ? elRect.height : 0;
      const offsetHeight = typeof el.offsetHeight === 'number' && Number.isFinite(el.offsetHeight) ? el.offsetHeight : 0;
      const height = Math.max(rectHeight, offsetHeight);
      if (height <= 0) {
        setBootErrorClearancePx(null);
        return;
      }
      const relativeBottom =
        canvasRect && Number.isFinite(canvasRect.height) && canvasRect.height > 0 && elRect && rectHeight > 0
          ? elRect.bottom - canvasRect.top
          : 0;
      if (Number.isFinite(relativeBottom) && relativeBottom > 0) {
        setBootErrorClearancePx(Math.ceil(relativeBottom + 8));
        return;
      }
      const topOffset =
        typeof el.offsetTop === 'number' && Number.isFinite(el.offsetTop) && el.offsetTop > 0
          ? el.offsetTop
          : 8;
      setBootErrorClearancePx(Math.ceil(topOffset + height + 8));
    };
    syncBootErrorClearance();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => syncBootErrorClearance());
      observer.observe(el);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', syncBootErrorClearance);
    }
    onCleanup(() => {
      observer?.disconnect();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', syncBootErrorClearance);
      }
    });
  });

  createEffect(() => {
    if (!macroMenuOpen() || store.workspaceMode() !== 'rig') return;
    const syncMacroMaxHeight = () => {
      if (canvasAreaEl && canvasAreaEl.clientHeight > 0) {
        setMacroMaxHeightPx(Math.max(120, canvasAreaEl.clientHeight - 52));
      }
    };
    syncMacroMaxHeight();
    const onDown = (e: PointerEvent) => {
      if (macroWrapRef && !macroWrapRef.contains(e.target as Node)) {
        setMacroMenuOpen(false);
      }
    };
    const onKey = createEscapeDismissHandler(() => setMacroMenuOpen(false));
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', syncMacroMaxHeight);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', syncMacroMaxHeight);
    });
  });

  const handlePointerMove = (e: PointerEvent) => {
    if (!isPresenting() || isSuspended()) {
      if (viewport.hoveredSubsystem() !== null) {
        viewport.clearHover();
      }
      return;
    }
    if (e.buttons !== 0) {
      if (viewport.hoveredSubsystem() !== null) {
        viewport.clearHover();
      }
      return;
    }
    viewport.hoverAt(e.clientX, e.clientY);
  };

  const handlePointerDown = (e: PointerEvent) => {
    if (!isPresenting() || isSuspended()) {
      pointerDownPos = null;
      return;
    }
    if (e.button === 0 && !e.shiftKey) {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    }
  };

  const handlePointerUp = (e: PointerEvent) => {
    if (!isPresenting()) {
      pointerDownPos = null;
      return;
    }
    if (e.button !== 0 || !pointerDownPos) return;
    const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
    pointerDownPos = null;
    if (isSuspended()) return;
    if (dist < 5) {
      viewport.pickAt(e.clientX, e.clientY);
    }
  };

  const handlePointerCancel = () => {
    pointerDownPos = null;
  };

  const jumpToViolationTarget = (target: ViolationJumpTarget) => {
    if (!jumpToParameterPath(store, target.path)) {
      if (target.kind === 'setup' && target.subsystemId) {
        setupTabs.openTab(target.subsystemId);
        store.setLeftBenchMode('setup');
      } else {
        store.setLeftBenchMode('excitation');
      }
    }
  };

  const summary = () => setupTabs.vehicleSummary();
  const vehicle = () => setupTabs.vehicle();
  const derivedDims = createMemo(() => deriveVehicleDimensions(vehicle()));
  const layers = () => overlays.overlays();
  const hoveredMeta = () => {
    const id = viewport.hoveredSubsystem();
    return id ? SUBSYSTEM_REGISTRY[id] : null;
  };
  const visibleHoveredMeta = () => (layers().showLabels ? hoveredMeta() : null);
  const activePresetName = () => {
    const id = setupTabs.alignedPresetId();
    return setupTabs.presets().find((p) => p.id === id)?.name ?? '自定义调校';
  };
  const modifiedNames = () => {
    const mods = summary().modifiedSubsystems;
    if (mods.length === 0) return '原厂基线 (0 项改动)';
    return mods.map((id) => SUBSYSTEM_REGISTRY[id].shortLabelZh).join(' · ');
  };

  const focusedTrackLabel = () => {
    const tracks = physics.tracks();
    if (tracks.length < 2) return null;
    const focusId = playback.focusTrackId();
    return tracks.find((t) => t.id === focusId)?.label ?? tracks[0]?.label ?? null;
  };

  const anchorStateOf = (id: CameraAnchorId): CameraAnchorAlignmentState =>
    camera.anchorStates()[id] ?? 'idle';

  const macroAggregateState = createMemo<CameraAnchorAlignmentState>(() => {
    const states = camera.anchorStates();
    let hasTransitioning = false;
    for (const id of MACRO_CAMERA_ANCHOR_IDS) {
      const st = states[id];
      if (st === 'aligned') return 'aligned';
      if (st === 'transitioning') hasTransitioning = true;
    }
    return hasTransitioning ? 'transitioning' : 'idle';
  });

  const activeMacroSpec = createMemo(() => {
    const states = camera.anchorStates();
    for (const id of MACRO_CAMERA_ANCHOR_IDS) {
      if (states[id] === 'aligned' || states[id] === 'transitioning') {
        return CAMERA_ANCHOR_SPECS[id];
      }
    }
    return null;
  });

  const isPerspective = () => camera.projection() === 'perspective';
  const isOrthographic = () => camera.projection() === 'orthographic';
  const violations = () => physics.feasibilityReport().violations;

  const dimsText = () => {
    const dims = derivedDims();
    if (!dims) return '机构几何未闭合';
    return `${Math.round(dims.wheelbase * 1000)} / ${Math.round(dims.trackFront * 1000)}/${Math.round(dims.trackRear * 1000)} mm`;
  };

  return (
    <div id="rigStagePane" class="rig-stage-pane" data-suspended={isSuspended() ? 'true' : 'false'}>
      <div
        ref={(el) => {
          canvasAreaEl = el;
        }}
        class="rig-stage-canvas-area"
      >
        <div
          id="rigStageUnderlay"
          class="rig-stage-underlay"
          inert={isUnderlayInert()}
          aria-hidden={isUnderlayInert() ? 'true' : undefined}
        >
        <div class="rig-tl-controls">
          <button
            id="btnSummaryPop"
            type="button"
            class={viewport.vehicleSummaryOpen() ? 'hud-btn open' : 'hud-btn'}
            aria-expanded={viewport.vehicleSummaryOpen()}
            onClick={() => {
              setMacroMenuOpen(false);
              viewport.toggleVehicleSummary();
            }}
          >
            ⓘ 车辆摘要
          </button>
          <button
            id="btnLayersPop"
            type="button"
            class={viewport.layersPopoverOpen() ? 'hud-btn open' : 'hud-btn'}
            aria-expanded={viewport.layersPopoverOpen()}
            onClick={() => {
              setMacroMenuOpen(false);
              viewport.toggleLayersPopover();
            }}
          >
            👁 图层与标注
          </button>
        </div>

        <Show when={viewport.vehicleSummaryOpen()}>
          <div id="summaryPopover" class="rig-popover" role="region" aria-label="整车静态体检与改装摘要">
            <div class="pop-head">
              <span class="pop-head-title">整车静态摘要 · {activePresetName()}</span>
              <button
                type="button"
                class="pop-close"
                aria-label="关闭车辆摘要"
                onClick={() => viewport.setVehicleSummaryOpen(false)}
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
                  <div class="kv-v">{dimsText()}</div>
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

        <Show when={viewport.layersPopoverOpen()}>
          <div id="layersPopover" class="rig-popover layers-pop" role="region" aria-label="图层与空间标注控制">
            <div class="pop-head">
              <span class="pop-head-title">图层、透视与空间标注</span>
              <button
                type="button"
                class="pop-close"
                aria-label="关闭图层与标注"
                onClick={() => viewport.setLayersPopoverOpen(false)}
              >
                ✕
              </button>
            </div>
            <div class="pop-body" id="layerCheckList">
              <For each={OVERLAY_ROWS}>
                {(row) => {
                  const active = () => layers()[row.key];
                  return (
                    <button
                      type="button"
                      class="layer-row"
                      data-layer={row.key}
                      aria-pressed={active()}
                      title={row.title}
                      onClick={() => overlays.toggleOverlay(row.key)}
                    >
                      <span class="layer-row-left">
                        <span
                          class="layer-swatch"
                          style={{
                            background: row.swatchBg(active()),
                            ...(row.swatchBorder ? { 'border-color': row.swatchBorder(active()) } : {}),
                          }}
                        />
                        {row.label}
                      </span>
                      <span class={active() ? 'sq-check checked' : 'sq-check'}>✓</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>

        <div
          id="rigPickHud"
          class={visibleHoveredMeta() ? 'rig-pick-hud mono active' : 'rig-pick-hud mono'}
          title="17-OBB 解析拾取：单击车体部件仅展开左下对应子系统调校标签，绝不移动相机"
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

        <div
          id="viewport"
          ref={(el) => {
            viewportEl = el;
          }}
          class={isSuspended() ? 'rig-viewport is-suspended' : 'rig-viewport'}
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={() => viewport.clearHover()}
        />

        <div class="rig-bl-stamp">
          <span>
            t = <b id="rigStampT">{playback.cursorTimeS().toFixed(2)} s</b>
          </span>
          <span>
            v0 = <b id="rigStampV">{excTabs.boundary().speedKph.toFixed(0)} km/h</b>
          </span>
          <Show
            when={focusedTrackLabel()}
            fallback={<span class="rig-bl-subtitle">SE(2) 全天球网格 + 七柱台架</span>}
          >
            {(label) => <span class="rig-bl-subtitle">3D 聚焦 · {label()}</span>}
          </Show>
        </div>

        <div class={macroMenuOpen() ? 'rig-cam-bar has-macro-open' : 'rig-cam-bar'} role="toolbar" aria-label="台架相机视角与投影控制">
          <div class="rig-cam-group" role="group" aria-label="整车六向标准视角">
            <For each={STANDARD_CAMERA_ANCHOR_IDS}>
              {(id, idx) => {
                const spec = CAMERA_ANCHOR_SPECS[id];
                const state = () => anchorStateOf(id);
                return (
                  <button
                    type="button"
                    data-cam={id}
                    data-cam-state={state()}
                    aria-pressed={state() === 'aligned'}
                    class={`cam-btn cam-state-${state()}${state() === 'aligned' ? ' active' : ''}`}
                    title={`${spec.labelZh}（快捷键 ${idx() + 1} · 状态：${state()}）`}
                    onClick={() => camera.driveToAnchor(id)}
                  >
                    {spec.labelZh}
                  </button>
                );
              }}
            </For>
          </div>

          <div
            ref={(el) => {
              macroWrapRef = el;
            }}
            class="rig-macro-wrap"
          >
            <button
              id="btnMacroCamMenu"
              type="button"
              class={`cam-btn cam-macro-trigger cam-state-${macroAggregateState()}${macroAggregateState() === 'aligned' ? ' active' : ''}${macroMenuOpen() ? ' open' : ''}`}
              data-cam-state={macroAggregateState()}
              aria-haspopup="menu"
              aria-expanded={macroMenuOpen()}
              title={
                activeMacroSpec()
                  ? `微距检视：${activeMacroSpec()!.labelZh}`
                  : '打开 8 项机械与气动微距检视锚点列表'
              }
              onClick={toggleMacroMenu}
            >
              <span>微距检视</span>
              <span class="cam-caret" aria-hidden="true">▾</span>
            </button>
            <Show when={macroMenuOpen()}>
              <div
                id="macroCamPopover"
                class="rig-macro-popover"
                role="menu"
                aria-label="机械与气动微距检视锚点"
                style={
                  macroMaxHeightPx() !== null
                    ? { '--rig-macro-max-h': `${macroMaxHeightPx()}px` }
                    : undefined
                }
              >
                <div class="rig-macro-head">微距检视锚点 (8)</div>
                <For each={MACRO_CAMERA_ANCHOR_IDS}>
                  {(id) => {
                    const spec = CAMERA_ANCHOR_SPECS[id];
                    const state = () => anchorStateOf(id);
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        data-cam={id}
                        data-cam-state={state()}
                        class={`rig-macro-item cam-state-${state()}${state() === 'aligned' ? ' active' : ''}`}
                        onClick={() => {
                          camera.driveToAnchor(id);
                          setMacroMenuOpen(false);
                        }}
                      >
                        <span class={`rig-macro-dot is-${state()}`} aria-hidden="true" />
                        <span class="rig-macro-label">{spec.labelZh}</span>
                        <Show when={state() !== 'idle'}>
                          <span class="rig-macro-state mono">
                            {state() === 'aligned' ? '已对齐' : '迁移中'}
                          </span>
                        </Show>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>

          <div
            id="camProjectionCapsule"
            class="rig-cam-group cam-proj-capsule"
            role="group"
            aria-label="相机投影方式切换"
          >
            <button
              id="btnCamPerspective"
              type="button"
              data-projection="perspective"
              aria-pressed={isPerspective()}
              data-active={isPerspective() ? 'true' : 'false'}
              class={isPerspective() ? 'cam-btn cam-proj-btn active' : 'cam-btn cam-proj-btn'}
              title="切换至透视投影"
              onClick={() => camera.setProjection('perspective')}
            >
              透视
            </button>
            <button
              id="btnCamOrthographic"
              type="button"
              data-projection="orthographic"
              aria-pressed={isOrthographic()}
              data-active={isOrthographic() ? 'true' : 'false'}
              class={isOrthographic() ? 'cam-btn cam-proj-btn active' : 'cam-btn cam-proj-btn'}
              title="切换至正交投影"
              onClick={() => camera.setProjection('orthographic')}
            >
              正交
            </button>
          </div>
        </div>
        </div>

        <Show when={showStageFallback()}>
          <div class={hasStageError() ? 'rig-stage-fallback is-error' : 'rig-stage-fallback'}>
            <Show when={!hasStageError()}>
              <LoadingSpinner size="md" tone="amber" label="正在初始化 3D 台架视口" />
            </Show>
            <span class="rig-stage-fallback-code">FS-01 · 3D FULL-SPHERE GRID & 7-POST RIG STAGE</span>
            <span class="rig-stage-fallback-sub">
              {viewport.activeBackend().toUpperCase()} · 17-OBB PICKING READY
            </span>
          </div>
        </Show>

        <Show when={isSuspended()}>
          <div
            id="rigSuspendedOverlay"
            class={`suspended-overlay rig-suspended-overlay${isSuspendedOpaqueBackdrop() ? ' is-opaque-backdrop' : ''}${hasBootErrorBanner() ? ' has-boot-error' : ''}`}
            data-opaque-backdrop={isSuspendedOpaqueBackdrop() ? 'true' : 'false'}
            data-has-boot-error={hasBootErrorBanner() ? 'true' : 'false'}
            style={
              hasBootErrorBanner() && bootErrorClearancePx() !== null
                ? { '--rig-boot-error-clearance': `${bootErrorClearancePx()}px` }
                : undefined
            }
            role="alert"
            aria-label="物理不可行暂态挂起遮罩"
          >
            <div class="suspended-overlay-card">
              <div class="suspended-overlay-head">
                <span class="suspended-badge mono">物理未闭合挂起</span>
                <span class="suspended-title">当前参数暂态超出物理可行域 Ω</span>
              </div>
              <p class="suspended-desc">
                已冻结 3D 台架与播控以免误读旧轨迹。点击下方冲突参数标签跳转调整，回到可行域后自动恢复求解。
              </p>
              <div class="suspended-violation-list">
                <For each={violations()}>
                  {(violation) => {
                    const targets = resolveViolationJumpTargets(violation);
                    return (
                      <div class="suspended-violation-item" data-violation-id={violation.id}>
                        <div class="suspended-violation-main">
                          <span class="suspended-violation-msg">{violation.message}</span>
                          <span class="suspended-violation-margin mono">
                            余量 {violation.margin.toFixed(2)} {formatViolationUnit(violation.unit, violation.id)}
                          </span>
                        </div>
                        <Show when={targets.length > 0}>
                          <div class="suspended-jump-group">
                            <For each={targets}>
                              {(target) => (
                                <button
                                  type="button"
                                  class="suspended-jump-btn"
                                  data-violation-jump={target.key}
                                  title={`跳转至 ${target.label}（${target.path}）`}
                                  onClick={() => jumpToViolationTarget(target)}
                                >
                                  定位 · {target.label}
                                </button>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        </Show>

        <Show when={stageErrorMessage()}>
          {(err) => (
            <div
              ref={(el) => {
                setBootErrorEl(el);
              }}
              class={isSuspended() ? 'rig-boot-error is-stacked-above-suspended' : 'rig-boot-error'}
              role="alert"
            >
              <span class="rig-boot-error-text">内核初始化失败：{err()}</span>
              <Show when={canRetryPresentation()}>
                <button
                  id="btnRetryPresentation"
                  type="button"
                  class="rig-boot-retry-btn"
                  onClick={() => viewport.retryPresentation()}
                >
                  重试初始化
                </button>
              </Show>
            </div>
          )}
        </Show>
      </div>

      <TimelineTransportBar />
    </div>
  );
}
