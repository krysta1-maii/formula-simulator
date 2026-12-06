import { For, Show } from 'solid-js';
import {
  SKETCH_PLATE_PALETTE,
  type SketchArrowPrimitive,
  type SketchPlateDescriptor,
  type SketchPlatePlaybackState,
} from '../../domain/workstation';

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

/**
 * Warm-white `#FAF8F2` Giorgio Piola / patent technical drawing SVG placeholder
 * covering all 11 `SubsystemId`s with 45° drafting hatching, warm-yellow target
 * highlight, and animated crimson/cobalt force & torque vectors.
 */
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

      {/* Warm drafting paper + subtle millimeter grid + technical border */}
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

      {/* Reference engineering geometry (fine ink & 45° section hatching) */}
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

      {/* Primary target tuning hardware (warm-yellow highlight fill & bold amber-ink stroke) */}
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

      {/* Force & torque vector arrows (crimson input / cobalt reaction) */}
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

      {/* Technical callout leaders */}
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

/**
 * Displays the `#FAF8F2` engineering sketch plate card for the active subsystem.
 * Supports `.webm` loop playback when `effectiveMode === 'video-loop'` and silently
 * falls back to `<SketchPlatePlaceholder />` on `<video onError>` with zero console noise.
 */
export function SketchPlateViewer(props: SketchPlateViewerProps) {
  const showVideo = () =>
    props.playbackState.effectiveMode === 'video-loop'
    && Boolean(props.playbackState.videoSrc)
    && !props.playbackState.videoFailed;

  return (
    <div class="sketch-well">
      <div
        id="sketchPlateCard"
        class="sketch-plate-card"
        data-subsystem={props.plate.subsystemId}
        data-plate-mode={showVideo() ? 'video-loop' : 'placeholder'}
      >
        <div class="plate-topbar">
          <div>
            <span id="plateCode">{props.plate.drawingCode}</span>
            {' · '}
            <strong id="plateTitle">{props.plate.title}</strong>
          </div>
          <div id="plateMeta">
            {showVideo() ? 'WEBM LOOP · ISO-E' : 'ISO-E 矢量工程手稿 · #FAF8F2'}
          </div>
        </div>

        <div id="plateCanvas" class="plate-canvas">
          <Show
            when={showVideo()}
            fallback={<SketchPlatePlaceholder plate={props.plate} />}
          >
            <video
              src={props.playbackState.videoSrc ?? undefined}
              poster={props.plate.posterSrc}
              autoplay
              loop
              muted
              playsinline
              onError={() => props.onVideoError('video-decode-failed')}
            />
          </Show>
        </div>

        <div class="plate-footer">
          <span id="plateCaption" class="plate-caption">
            {props.plate.physicsSummary}
          </span>
          <div class="plate-legend">
            <span class="plate-leg-item">
              <span class="plate-swatch" style={{ background: '#D99B16' }} />
              目标件
            </span>
            <span class="plate-leg-item">
              <span class="plate-swatch" style={{ background: '#D93829' }} />
              输入载
            </span>
            <span class="plate-leg-item">
              <span class="plate-swatch" style={{ background: '#1F6FD6' }} />
              反力矩
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
