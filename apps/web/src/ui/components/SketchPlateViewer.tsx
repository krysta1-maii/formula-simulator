import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  SKETCH_PLATE_PALETTE,
  type SketchArrowPrimitive,
  type SketchPlateDescriptor,
  type SketchPlatePlaybackState,
} from '../../domain/workstation';
import { LoadingSpinner } from './LoadingSpinner';

export interface SketchPlatePlaceholderProps {
  readonly plate: SketchPlateDescriptor;
}

function arrowMotionClass(motion: SketchArrowPrimitive['motion']): string {
  switch (motion) {
    case 'flow':
      return 'sketch-motion-flow';
    case 'pulse':
      return 'sketch-motion-pulse';
    case 'oscillate':
      return 'sketch-motion-oscillate';
  }
}

export function SketchPlatePlaceholder(props: SketchPlatePlaceholderProps) {
  const spec = () => props.plate.placeholder;
  const gridPatternId = () => `sketchGrid-${props.plate.subsystemId}`;
  const hatchPatternId = () => `sketchHatch-${props.plate.subsystemId}`;

  return (
    <svg
      class="sketch-plate-svg"
      data-sketch-placeholder={props.plate.subsystemId}
      viewBox={spec().viewBox}
      preserveAspectRatio="xMidYMid meet"
      aria-label={`${props.plate.title} 机械原理手稿图`}
    >
      <defs>
        <pattern
          id={gridPatternId()}
          width={spec().gridSpacingPx}
          height={spec().gridSpacingPx}
          patternUnits="userSpaceOnUse"
        >
          <path
            d={`M ${spec().gridSpacingPx} 0 L 0 0 0 ${spec().gridSpacingPx}`}
            fill="none"
            stroke={SKETCH_PLATE_PALETTE.gridLine}
            stroke-width="0.7"
          />
        </pattern>
        <pattern
          id={hatchPatternId()}
          width="8"
          height="8"
          patternTransform="rotate(45 0 0)"
          patternUnits="userSpaceOnUse"
        >
          <line
            x1="0"
            y1="0"
            x2="0"
            y2="8"
            stroke={SKETCH_PLATE_PALETTE.hatching}
            stroke-width="1"
            stroke-opacity="0.45"
          />
        </pattern>
      </defs>

      <rect width="640" height="360" fill={SKETCH_PLATE_PALETTE.paper} />
      <rect width="640" height="360" fill={`url(#${gridPatternId()})`} />
      <rect
        x="10"
        y="10"
        width="620"
        height="340"
        fill="none"
        stroke="#CFC8B8"
        stroke-width="1"
      />
      <text
        x="20"
        y="26"
        font-family="JetBrains Mono, Consolas, monospace"
        font-size="9"
        fill="#7C786E"
      >
        {props.plate.drawingCode} · {props.plate.titleEn.toUpperCase()}
      </text>

      <g>
        <For each={spec().referenceGeometry}>
          {(item) => (
            <path
              d={item.d}
              fill={item.hatched ? `url(#${hatchPatternId()})` : 'none'}
              stroke={SKETCH_PLATE_PALETTE.ink}
              stroke-width={item.strokeWidth}
              stroke-dasharray={item.dashed ? '5 4' : undefined}
              stroke-linecap="round"
              stroke-linejoin="round"
              opacity={item.opacity ?? 0.85}
            />
          )}
        </For>
      </g>

      <g>
        <For each={spec().highlightGeometry}>
          {(item) => (
            <path
              d={item.d}
              fill={item.filled ? SKETCH_PLATE_PALETTE.highlightFill : 'none'}
              stroke={SKETCH_PLATE_PALETTE.highlightStroke}
              stroke-width={item.strokeWidth}
              stroke-dasharray={item.dashed ? '6 3' : undefined}
              stroke-linecap="round"
              stroke-linejoin="round"
              opacity={item.opacity ?? 0.96}
            />
          )}
        </For>
      </g>

      <g>
        <For each={spec().forceArrows}>
          {(arrow) => {
            const color = () =>
              arrow.role === 'input'
                ? SKETCH_PLATE_PALETTE.forceInput
                : SKETCH_PLATE_PALETTE.forceReaction;
            return (
              <g>
                <path
                  d={arrow.d}
                  fill="none"
                  stroke={color()}
                  stroke-width="2.4"
                  stroke-linecap="round"
                  class={arrowMotionClass(arrow.motion)}
                />
                <polygon
                  points="-9,-4.5 1,0 -9,4.5"
                  fill={color()}
                  transform={`translate(${arrow.tip[0]}, ${arrow.tip[1]}) rotate(${arrow.tipAngleDeg})`}
                />
                <text
                  x={arrow.labelPos[0]}
                  y={arrow.labelPos[1]}
                  fill={color()}
                  font-family="JetBrains Mono, Consolas, monospace"
                  font-size="11"
                  font-weight="700"
                >
                  {arrow.label}
                </text>
              </g>
            );
          }}
        </For>
      </g>

      <g>
        <For each={spec().callouts}>
          {(callout) => (
            <g>
              <line
                x1={callout.anchor[0]}
                y1={callout.anchor[1]}
                x2={callout.textPos[0]}
                y2={callout.textPos[1] - 4}
                stroke="#6B7075"
                stroke-width="0.9"
                stroke-dasharray="2 2"
              />
              <circle
                cx={callout.anchor[0]}
                cy={callout.anchor[1]}
                r="2.6"
                fill={SKETCH_PLATE_PALETTE.ink}
              />
              <text
                x={callout.textPos[0]}
                y={callout.textPos[1]}
                text-anchor="middle"
                fill={SKETCH_PLATE_PALETTE.ink}
                font-family="JetBrains Mono, Consolas, monospace"
                font-size="9.5"
                font-weight="600"
              >
                {callout.label}
              </text>
            </g>
          )}
        </For>
      </g>
    </svg>
  );
}

export interface SketchPlateViewerProps {
  readonly plate: SketchPlateDescriptor;
  readonly playbackState: SketchPlatePlaybackState;
  readonly onVideoError: (reason?: string) => void;
}

function readPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function SketchPlateViewer(props: SketchPlateViewerProps) {
  const [prefersReducedMotion, setPrefersReducedMotion] = createSignal(readPrefersReducedMotion());
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | null>(null);

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleMotionChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleMotionChange);
      onCleanup(() => mql.removeEventListener('change', handleMotionChange));
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handleMotionChange);
      onCleanup(() => mql.removeListener(handleMotionChange));
    }
  }

  const showVideo = () =>
    props.playbackState.effectiveMode === 'video-loop'
    && Boolean(props.playbackState.videoSrc)
    && !props.playbackState.videoFailed;

  const activeVideoSrc = () =>
    showVideo() ? (props.playbackState.videoSrc ?? null) : null;
  const [mediaLoading, setMediaLoading] = createSignal(Boolean(activeVideoSrc()));
  let trackedVideoSrc: string | null = activeVideoSrc();
  let trackedVideoEl: HTMLVideoElement | null = null;

  createEffect(() => {
    const src = activeVideoSrc();
    const el = videoEl();
    if (!src) {
      trackedVideoSrc = null;
      trackedVideoEl = null;
      setMediaLoading(false);
      if (el !== null) {
        setVideoEl(null);
      }
      return;
    }
    const srcChanged = src !== trackedVideoSrc;
    const elChanged = el !== trackedVideoEl;
    trackedVideoSrc = src;
    trackedVideoEl = el;
    if (srcChanged) {
      setMediaLoading(!(el !== null && elChanged && el.readyState >= 2));
      return;
    }
    if (el !== null && el.readyState >= 2) {
      setMediaLoading(false);
    }
  });

  createEffect(() => {
    const active = showVideo();
    const reduced = prefersReducedMotion();
    const el = videoEl();
    if (!active || !el) return;
    el.autoplay = !reduced;
    el.loop = !reduced;
    if (reduced) {
      el.pause();
    } else {
      const playPromise = el.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        void playPromise.catch(() => {});
      }
    }
  });

  const metaLabel = () => {
    if (showVideo()) {
      return prefersReducedMotion() ? 'ISO-E 静态手稿帧 · 减少动态' : 'WEBM LOOP · ISO-E';
    }
    return 'ISO-E 矢量工程手稿';
  };

  return (
    <div class="sketch-well">
      <div
        id="sketchPlateCard"
        class="sketch-plate-card"
        data-subsystem={props.plate.subsystemId}
        data-plate-mode={showVideo() ? 'video-loop' : 'placeholder'}
        data-reduced-motion={prefersReducedMotion() ? 'true' : 'false'}
      >
        <div class="plate-topbar">
          <div>
            <span id="plateCode">{props.plate.drawingCode}</span>
            {' · '}
            <strong id="plateTitle">{props.plate.title}</strong>
          </div>
          <div id="plateMeta" title={props.plate.parameterHint}>
            {metaLabel()}
          </div>
        </div>

        <div id="plateCanvas" class="plate-canvas">
          <Show
            when={showVideo()}
            fallback={<SketchPlatePlaceholder plate={props.plate} />}
          >
            <video
              ref={(el) => {
                setVideoEl(el);
                if (el && el.readyState >= 2) {
                  setMediaLoading(false);
                }
              }}
              src={props.playbackState.videoSrc ?? undefined}
              poster={props.plate.posterSrc}
              autoplay={!prefersReducedMotion()}
              loop={!prefersReducedMotion()}
              controls={prefersReducedMotion()}
              muted
              playsinline
              preload={prefersReducedMotion() ? 'metadata' : 'auto'}
              data-reduced-motion-paused={prefersReducedMotion() ? 'true' : 'false'}
              onLoadedData={(event) => {
                setMediaLoading(false);
                if (prefersReducedMotion()) {
                  event?.currentTarget?.pause();
                }
              }}
              onCanPlay={() => {
                setMediaLoading(false);
              }}
              onError={() => {
                setMediaLoading(false);
                props.onVideoError('video-decode-failed');
              }}
            />
          </Show>
          <Show when={showVideo() && mediaLoading()}>
            <div
              class="fs01-sketch-loading"
              data-sketch-media-loading="true"
              role="status"
            >
              <LoadingSpinner size="sm" tone="ink" />
              <span>正在加载工程手稿…</span>
            </div>
          </Show>
        </div>

        <div class="plate-footer">
          <span id="plateCaption" class="plate-caption">
            {props.plate.physicsSummary}
          </span>
          <div class="plate-legend">
            <span class="plate-leg-item">
              <span class="plate-swatch" style={{ background: SKETCH_PLATE_PALETTE.highlightStroke }} />
              目标件
            </span>
            <span class="plate-leg-item">
              <span class="plate-swatch" style={{ background: SKETCH_PLATE_PALETTE.forceInput }} />
              输入载
            </span>
            <span class="plate-leg-item">
              <span class="plate-swatch" style={{ background: SKETCH_PLATE_PALETTE.forceReaction }} />
              反作用
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
