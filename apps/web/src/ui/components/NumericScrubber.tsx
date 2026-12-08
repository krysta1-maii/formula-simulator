import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import {
  isParameterValueInSlice,
  type ConstraintViolationV1,
  type ParameterFeasibilitySliceV1,
} from '@fs01/protocol';
import { getParameterDisplayLabel } from './param-metadata';

export interface NumericScrubberProps {
  readonly id?: string;
  readonly path?: string;
  readonly label: string;
  readonly value: number;
  readonly baseline?: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly decimals?: number;
  readonly unit?: string;
  readonly readoutHint?: string | null;
  readonly disabled?: boolean;
  readonly highlighted?: boolean;
  readonly feasibilitySlice?: ParameterFeasibilitySliceV1 | null;
  readonly violations?: readonly ConstraintViolationV1[];
  readonly onJumpToPath?: (path: string) => void;
  readonly onChange: (next: number) => void;
}

export interface FeasibilityBandSegment {
  readonly startPct: number;
  readonly widthPct: number;
  readonly lo: number;
  readonly hi: number;
}

export interface FeasibilityBandModel {
  readonly hasSlice: boolean;
  readonly isDeepWater: boolean;
  readonly feasibleSegments: readonly FeasibilityBandSegment[];
  readonly forbiddenSegments: readonly FeasibilityBandSegment[];
  readonly bestApproachPct: number | null;
  readonly bestApproachValue: number | null;
}

export interface ConflictInfo {
  readonly relevantViolations: readonly ConstraintViolationV1[];
  readonly siblingPaths: readonly string[];
  readonly hasViolation: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function inferScrubberDecimals(step: number): number {
  if (!Number.isFinite(step) || step >= 1) return 0;
  const s = String(step);
  const dot = s.indexOf('.');
  return dot >= 0 ? s.length - dot - 1 : 2;
}

export function snapScrubberValue(
  raw: number,
  min: number,
  max: number,
  step: number,
  decimals: number,
): number {
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const snapped = Math.round((raw - min) / safeStep) * safeStep + min;
  const clamped = clamp(snapped, min, max);
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  const rounded = Math.round(clamped * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

export function valueToPercent(value: number, min: number, max: number): number {
  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) return 0;
  return clamp(((value - min) / span) * 100, 0, 100);
}

export function computeFeasibilityBandSegments(
  slice: ParameterFeasibilitySliceV1 | null | undefined,
  min: number,
  max: number,
): FeasibilityBandModel {
  const span = max - min;
  if (!slice || !Number.isFinite(span) || span <= 0) {
    return {
      hasSlice: false,
      isDeepWater: false,
      feasibleSegments: [],
      forbiddenSegments: [],
      bestApproachPct: null,
      bestApproachValue: null,
    };
  }

  const rawIntervals: Array<[number, number]> = [];
  for (const pair of slice.intervals) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const rawLo = Number(pair[0]);
    const rawHi = Number(pair[1]);
    if (!Number.isFinite(rawLo) || !Number.isFinite(rawHi)) continue;
    const lo = clamp(Math.min(rawLo, rawHi), min, max);
    const hi = clamp(Math.max(rawLo, rawHi), min, max);
    if (hi >= lo) {
      rawIntervals.push([lo, hi]);
    }
  }
  rawIntervals.sort((a, b) => a[0] - b[0]);

  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of rawIntervals) {
    const prev = merged[merged.length - 1];
    if (prev && lo <= prev[1] + span * 1e-6) {
      prev[1] = Math.max(prev[1], hi);
    } else {
      merged.push([lo, hi]);
    }
  }

  const isDeepWater = merged.length === 0;
  const feasibleSegments: FeasibilityBandSegment[] = merged.map(([lo, hi]) => {
    const startPct = valueToPercent(lo, min, max);
    const endPct = valueToPercent(hi, min, max);
    return {
      startPct,
      widthPct: Math.max(0.8, endPct - startPct),
      lo,
      hi,
    };
  });

  const forbiddenSegments: FeasibilityBandSegment[] = [];
  if (isDeepWater) {
    forbiddenSegments.push({
      startPct: 0,
      widthPct: 100,
      lo: min,
      hi: max,
    });
  } else {
    let cursor = min;
    for (const [lo, hi] of merged) {
      if (lo > cursor + span * 1e-6) {
        const startPct = valueToPercent(cursor, min, max);
        const endPct = valueToPercent(lo, min, max);
        forbiddenSegments.push({
          startPct,
          widthPct: Math.max(0, endPct - startPct),
          lo: cursor,
          hi: lo,
        });
      }
      cursor = Math.max(cursor, hi);
    }
    if (cursor < max - span * 1e-6) {
      const startPct = valueToPercent(cursor, min, max);
      forbiddenSegments.push({
        startPct,
        widthPct: Math.max(0, 100 - startPct),
        lo: cursor,
        hi: max,
      });
    }
  }

  const hasBest = isDeepWater && Number.isFinite(slice.bestApproachValue);
  const bestVal = hasBest ? clamp(slice.bestApproachValue, min, max) : null;
  const bestApproachPct = bestVal !== null ? valueToPercent(bestVal, min, max) : null;

  return {
    hasSlice: true,
    isDeepWater,
    feasibleSegments,
    forbiddenSegments,
    bestApproachPct,
    bestApproachValue: bestVal,
  };
}

export function extractConflictInfo(
  path: string | undefined,
  slice: ParameterFeasibilitySliceV1 | null | undefined,
  violations: readonly ConstraintViolationV1[] | undefined,
): ConflictInfo {
  const list = violations ?? [];
  const isDeepWater = Boolean(slice && slice.intervals.length === 0);
  if (list.length === 0) {
    return {
      relevantViolations: [],
      siblingPaths: [],
      hasViolation: false,
    };
  }

  const direct = path
    ? list.filter((v) => v.involvedPaths.includes(path))
    : [];
  const relevant = direct.length > 0 ? direct : (isDeepWater ? list : []);
  const siblingSet = new Set<string>();
  for (const v of relevant) {
    for (const p of v.involvedPaths) {
      if (p && p !== path) {
        siblingSet.add(p);
      }
    }
  }

  return {
    relevantViolations: relevant,
    siblingPaths: Array.from(siblingSet),
    hasViolation: direct.length > 0,
  };
}

export function NumericScrubber(props: NumericScrubberProps) {
  const [dragging, setDragging] = createSignal(false);
  const [previewValue, setPreviewValue] = createSignal(props.value);
  const [focusedInput, setFocusedInput] = createSignal(false);
  const [inputDraft, setInputDraft] = createSignal('');
  const [inputDirty, setInputDirty] = createSignal(false);

  let trackRef: HTMLDivElement | undefined;
  let inputRef: HTMLInputElement | undefined;
  let activePointerId: number | null = null;

  const decimals = () => props.decimals ?? inferScrubberDecimals(props.step);
  const displayValue = () => (dragging() ? previewValue() : props.value);

  createEffect(() => {
    const val = displayValue();
    const dec = decimals();
    if (!focusedInput() || !inputDirty()) {
      setInputDraft(val.toFixed(dec));
    }
  });

  const valuePct = () => valueToPercent(displayValue(), props.min, props.max);
  const baselinePct = () =>
    props.baseline !== undefined ? valueToPercent(props.baseline, props.min, props.max) : null;

  const delta = () => {
    if (props.baseline === undefined) return 0;
    return displayValue() - props.baseline;
  };

  const isChanged = () => Math.abs(delta()) > props.step * 0.25;

  const deltaText = () => {
    if (props.baseline === undefined || !isChanged()) return '—';
    const d = delta();
    return `${d > 0 ? '+' : ''}${d.toFixed(decimals())}`;
  };

  const bandModel = createMemo(() =>
    computeFeasibilityBandSegments(props.feasibilitySlice, props.min, props.max),
  );

  const conflictInfo = createMemo(() =>
    extractConflictInfo(props.path, props.feasibilitySlice, props.violations),
  );

  const isValueInfeasible = createMemo(() => {
    const slice = props.feasibilitySlice;
    if (slice) {
      if (slice.intervals.length === 0) return true;
      return !isParameterValueInSlice(slice, displayValue(), Math.max(1e-6, props.step * 1e-4));
    }
    return conflictInfo().hasViolation;
  });

  const showConflictHint = createMemo(() =>
    bandModel().isDeepWater || conflictInfo().hasViolation,
  );

  const commitValue = (raw: number) => {
    if (props.disabled || !Number.isFinite(raw)) return;
    const next = snapScrubberValue(raw, props.min, props.max, props.step, decimals());
    if (Math.abs(next - props.value) > 1e-9) {
      props.onChange(next);
    }
  };

  const commitInputDraft = () => {
    if (!inputDirty()) {
      setInputDraft(props.value.toFixed(decimals()));
      return;
    }
    const parsed = Number(inputDraft().trim());
    setInputDirty(false);
    if (!Number.isFinite(parsed)) {
      setInputDraft(props.value.toFixed(decimals()));
      return;
    }
    const next = snapScrubberValue(parsed, props.min, props.max, props.step, decimals());
    setInputDraft(next.toFixed(decimals()));
    if (Math.abs(next - props.value) > 1e-9) {
      props.onChange(next);
    }
  };

  const revertInputDraft = () => {
    setInputDirty(false);
    setInputDraft(props.value.toFixed(decimals()));
  };

  const clientXToSnappedValue = (clientX: number): number => {
    const el = trackRef;
    if (!el) return displayValue();
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return displayValue();
    const norm = clamp((clientX - rect.left) / rect.width, 0, 1);
    const raw = props.min + norm * (props.max - props.min);
    return snapScrubberValue(raw, props.min, props.max, props.step, decimals());
  };

  const handleTrackPointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    activePointerId = e.pointerId;
    const nextPreview = clientXToSnappedValue(e.clientX);
    setPreviewValue(nextPreview);
    setDragging(true);
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
    }
  };

  const handleTrackPointerMove = (e: PointerEvent) => {
    if (!dragging() || activePointerId !== e.pointerId) return;
    const nextPreview = clientXToSnappedValue(e.clientX);
    setPreviewValue(nextPreview);
  };

  const handleTrackPointerUp = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    const finalPreview = Number.isFinite(e.clientX) && trackRef && trackRef.getBoundingClientRect().width > 0
      ? clientXToSnappedValue(e.clientX)
      : previewValue();
    activePointerId = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
    }
    if (e.button === 0) {
      commitValue(finalPreview);
    }
  };

  const handleTrackPointerCancel = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    setDragging(false);
    setPreviewValue(props.value);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
    }
  };

  const handleTrackKeyDown = (e: KeyboardEvent) => {
    if (props.disabled) return;
    const mult = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      commitValue(props.value + props.step * mult);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      commitValue(props.value - props.step * mult);
    } else if (e.key === 'Home') {
      e.preventDefault();
      commitValue(props.min);
    } else if (e.key === 'End') {
      e.preventDefault();
      commitValue(props.max);
    }
  };

  const handleInputKeyDown = (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    if (props.disabled) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitInputDraft();
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revertInputDraft();
      e.currentTarget.blur();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const mult = e.shiftKey ? 10 : 1;
      const baseParsed = inputDirty() ? Number(inputDraft().trim()) : props.value;
      const base = Number.isFinite(baseParsed) ? baseParsed : props.value;
      const dir = e.key === 'ArrowUp' ? 1 : -1;
      const next = snapScrubberValue(base + dir * props.step * mult, props.min, props.max, props.step, decimals());
      setInputDirty(false);
      setInputDraft(next.toFixed(decimals()));
      if (Math.abs(next - props.value) > 1e-9) {
        props.onChange(next);
      }
    }
  };

  const rowClass = () => {
    const classes = ['scrubber-row'];
    if (props.highlighted) classes.push('is-highlighted');
    if (isValueInfeasible()) classes.push('is-infeasible');
    return classes.join(' ');
  };

  const trackClass = () => {
    const classes = ['scrubber-track-channel'];
    if (dragging()) classes.push('is-dragging');
    if (isValueInfeasible()) classes.push('is-infeasible');
    if (props.disabled) classes.push('is-disabled');
    return classes.join(' ');
  };

  const numWrapClass = () => {
    const classes = ['scrubber-num-wrap'];
    if (dragging()) classes.push('is-dragging');
    if (isValueInfeasible()) classes.push('is-infeasible');
    return classes.join(' ');
  };

  return (
    <div
      id={props.id}
      class={rowClass()}
      data-param-path={props.path}
      data-deep-water={bandModel().isDeepWater ? 'true' : undefined}
      data-infeasible={isValueInfeasible() ? 'true' : undefined}
    >
      <div class="scrubber-meta">
        <span class="scrubber-name" title={props.label}>
          {props.label}
        </span>
        <span class="scrubber-meta-right">
          <Show when={props.unit}>
            <span class="scrubber-unit-tag">{props.unit}</span>
          </Show>
          <span class={isChanged() ? 'scrubber-delta changed' : 'scrubber-delta'}>
            {deltaText()}
          </span>
        </span>
      </div>

      <div class="scrubber-dual">
        <div
          ref={trackRef}
          class={trackClass()}
          role="slider"
          tabIndex={props.disabled ? -1 : 0}
          aria-label={props.label}
          aria-valuemin={props.min}
          aria-valuemax={props.max}
          aria-valuenow={displayValue()}
          aria-disabled={props.disabled ? 'true' : undefined}
          data-scrubber-track=""
          data-dragging={dragging() ? 'true' : 'false'}
          title="拖拽轨道纯本地预览，左键松开时离散提交"
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerUp}
          onPointerCancel={handleTrackPointerCancel}
          onLostPointerCapture={handleTrackPointerCancel}
          onKeyDown={handleTrackKeyDown}
        >
          <div class="scrubber-rail">
            <div class="scrubber-rail-fill" style={{ width: `${valuePct().toFixed(2)}%` }} />
            <Show when={baselinePct() !== null}>
              <div
                class="scrubber-baseline-tick"
                style={{ left: `${baselinePct()!.toFixed(2)}%` }}
              />
            </Show>
            <div
              class="scrubber-thumb"
              style={{ left: `${valuePct().toFixed(2)}%` }}
            />
          </div>

          <div
            class="scrubber-feas-band"
            data-feasibility-band=""
            aria-hidden="true"
          >
            <Show
              when={bandModel().hasSlice}
              fallback={<div class="scrubber-feas-ok" style={{ left: '0%', width: '100%' }} />}
            >
              <For each={bandModel().forbiddenSegments}>
                {(seg) => (
                  <div
                    class="scrubber-feas-forbid"
                    data-feas-zone="forbidden"
                    style={{
                      left: `${seg.startPct.toFixed(2)}%`,
                      width: `${seg.widthPct.toFixed(2)}%`,
                    }}
                  />
                )}
              </For>
              <For each={bandModel().feasibleSegments}>
                {(seg) => (
                  <div
                    class="scrubber-feas-ok"
                    data-feas-zone="feasible"
                    style={{
                      left: `${seg.startPct.toFixed(2)}%`,
                      width: `${seg.widthPct.toFixed(2)}%`,
                    }}
                  />
                )}
              </For>
              <Show when={bandModel().bestApproachPct !== null}>
                <div
                  class="scrubber-relief-marker"
                  data-relief-marker=""
                  data-relief-value={bandModel().bestApproachValue!.toFixed(decimals())}
                  style={{ left: `${bandModel().bestApproachPct!.toFixed(2)}%` }}
                />
              </Show>
            </Show>
          </div>
        </div>

        <div class={numWrapClass()}>
          <input
            ref={inputRef}
            id={props.id ? `${props.id}-input` : undefined}
            type="text"
            inputMode="decimal"
            class="scrubber-num-input"
            aria-label={`${props.label} 数值输入`}
            disabled={props.disabled}
            value={inputDraft()}
            onFocus={(e) => {
              setFocusedInput(true);
              setInputDirty(false);
              setInputDraft(props.value.toFixed(decimals()));
              e.currentTarget.select();
            }}
            onInput={(e) => {
              setInputDirty(true);
              setInputDraft(e.currentTarget.value);
            }}
            onBlur={() => {
              setFocusedInput(false);
              commitInputDraft();
            }}
            onKeyDown={handleInputKeyDown}
          />
        </div>
      </div>

      <Show when={props.readoutHint}>
        {(hint) => (
          <div class="scrubber-readout-hint" title={hint()}>
            {hint()}
          </div>
        )}
      </Show>

      <Show when={showConflictHint()}>
        <div
          class={bandModel().isDeepWater ? 'scrubber-conflict-hint is-deep-water' : 'scrubber-conflict-hint'}
          role="note"
          data-conflict-hint={props.path ?? props.id ?? ''}
        >
          <div class="scrubber-conflict-head">
            <span class="scrubber-conflict-msg">
              <Show
                when={bandModel().isDeepWater}
                fallback={
                  conflictInfo().relevantViolations[0]?.message
                  ?? '当前取值落入物理不可行禁区，请调整至绿色可行色带内'
                }
              >
                多重耦合深水区 · 减压落点 x* = {bandModel().bestApproachValue?.toFixed(decimals())}
                {props.unit ? ` ${props.unit}` : ''}
              </Show>
            </span>
            <Show when={bandModel().isDeepWater && bandModel().bestApproachValue !== null && !props.disabled}>
              <button
                type="button"
                class="scrubber-relief-btn"
                data-apply-relief={props.path ?? ''}
                onClick={() => {
                  if (bandModel().bestApproachValue !== null) {
                    commitValue(bandModel().bestApproachValue!);
                  }
                }}
              >
                移至 x*
              </button>
            </Show>
          </div>

          <Show when={bandModel().isDeepWater && conflictInfo().relevantViolations[0]?.message}>
            <div class="scrubber-conflict-msg">
              {conflictInfo().relevantViolations[0]!.message}
            </div>
          </Show>

          <Show when={conflictInfo().siblingPaths.length > 0}>
            <div class="scrubber-conflict-siblings">
              <span class="scrubber-conflict-cap">联动参数:</span>
              <For each={conflictInfo().siblingPaths}>
                {(sibPath) => (
                  <button
                    type="button"
                    class="scrubber-jump-btn"
                    data-jump-path={sibPath}
                    onClick={() => props.onJumpToPath?.(sibPath)}
                  >
                    ↗ {getParameterDisplayLabel(sibPath)}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
