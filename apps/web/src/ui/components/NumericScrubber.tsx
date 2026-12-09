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

export function parseNumericInputText(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function clampDirectNumericValue(raw: number, min: number, max: number): number {
  if (!Number.isFinite(raw)) return clamp(min, min, max);
  const clamped = clamp(raw, min, max);
  return clamped === 0 ? 0 : clamped;
}

export function formatScrubberValue(
  value: number,
  decimals: number,
  min?: number,
  max?: number,
): string {
  const safeVal = Object.is(value, -0) ? 0 : value;
  const safeDec = Math.max(0, Math.min(8, Math.trunc(decimals)));
  const fixed = safeVal.toFixed(safeDec);
  if (min !== undefined && max !== undefined) {
    const shown = Number(fixed);
    if (shown < min - 1e-12 || shown > max + 1e-12) {
      const extra = Math.max(
        safeDec,
        inferScrubberDecimals(min),
        inferScrubberDecimals(max),
        1,
      );
      return safeVal.toFixed(Math.min(6, extra));
    }
  }
  return fixed;
}

export function snapScrubberValue(
  raw: number,
  min: number,
  max: number,
  step: number,
  decimals: number,
): number {
  if (!Number.isFinite(raw)) {
    const fallback = clamp(min, min, max);
    return fallback === 0 ? 0 : fallback;
  }
  if (raw <= min) {
    return min === 0 ? 0 : min;
  }
  if (raw >= max) {
    return max === 0 ? 0 : max;
  }
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const snapped = Math.round(raw / safeStep) * safeStep;
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  const rounded = Math.round(snapped * factor) / factor;
  const clamped = clamp(rounded, min, max);
  return clamped === 0 ? 0 : clamped;
}

export function stepScrubberValue(
  current: number,
  direction: 1 | -1,
  multiplier: number,
  min: number,
  max: number,
  step: number,
  decimals: number,
): number {
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const safeMult = Number.isFinite(multiplier) && multiplier > 0 ? Math.trunc(multiplier) : 1;
  const ratio = current / safeStep;
  const targetIndex = direction > 0
    ? Math.floor(ratio + 1e-9) + safeMult
    : Math.ceil(ratio - 1e-9) - safeMult;
  const rawTarget = targetIndex * safeStep;
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  const rounded = Math.round(rawTarget * factor) / factor;
  const clamped = clamp(rounded, min, max);
  return clamped === 0 ? 0 : clamped;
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
    const a = Number(pair[0]);
    const b = Number(pair[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const rawLo = Math.min(a, b);
    const rawHi = Math.max(a, b);
    if (rawHi < min || rawLo > max) continue;
    const lo = clamp(rawLo, min, max);
    const hi = clamp(rawHi, min, max);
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
  overrideDeepWater?: boolean,
): ConflictInfo {
  const list = violations ?? [];
  const isDeepWater = overrideDeepWater ?? Boolean(slice && slice.intervals.length === 0);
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

export interface NumericScrubberControllerOptions {
  readonly getValue: () => number;
  readonly getMin: () => number;
  readonly getMax: () => number;
  readonly getStep: () => number;
  readonly getDecimals: () => number;
  readonly isDisabled: () => boolean;
  readonly onChange: (next: number) => void;
  readonly getTrackEl: () => HTMLDivElement | undefined;
  readonly getInputEl: () => HTMLInputElement | undefined;
  readonly getDragging: () => boolean;
  readonly setDragging: (next: boolean) => void;
  readonly getPreviewValue: () => number;
  readonly setPreviewValue: (next: number) => void;
  readonly getFocusedInput: () => boolean;
  readonly setFocusedInput: (next: boolean) => void;
  readonly getInputDraft: () => string;
  readonly setInputDraft: (next: string) => void;
  readonly getInputDirty: () => boolean;
  readonly setInputDirty: (next: boolean) => void;
  readonly getActiveElement?: () => Element | null;
}

export interface NumericScrubberController {
  readonly commitSnappedValue: (raw: number) => void;
  readonly commitDirectValue: (raw: number) => void;
  readonly commitInputDraft: () => void;
  readonly revertInputDraft: () => void;
  readonly handleInputFocus: (e: FocusEvent & { currentTarget: HTMLInputElement }) => void;
  readonly handleInputChange: (raw: string) => void;
  readonly handleInputBlur: () => void;
  readonly handleInputKeyDown: (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => void;
  readonly handleTrackPointerDown: (e: PointerEvent & { currentTarget: HTMLDivElement }) => void;
  readonly handleTrackPointerMove: (e: PointerEvent) => void;
  readonly handleTrackPointerUp: (e: PointerEvent & { currentTarget: HTMLDivElement }) => void;
  readonly handleTrackPointerCancel: (e: PointerEvent & { currentTarget: HTMLDivElement }) => void;
  readonly handleTrackKeyDown: (e: KeyboardEvent) => void;
}

export function createNumericScrubberController(
  options: NumericScrubberControllerOptions,
): NumericScrubberController {
  let activePointerId: number | null = null;

  const formatCurrent = (value: number): string =>
    formatScrubberValue(value, options.getDecimals(), options.getMin(), options.getMax());

  const getActiveEl = (): Element | null => {
    if (options.getActiveElement) return options.getActiveElement();
    return typeof document !== 'undefined' ? document.activeElement : null;
  };

  const commitExact = (next: number) => {
    if (options.isDisabled() || !Number.isFinite(next)) return;
    if (Math.abs(next - options.getValue()) > 1e-9) {
      options.onChange(next);
    }
  };

  const commitSnappedValue = (raw: number) => {
    if (options.isDisabled() || !Number.isFinite(raw)) return;
    const next = snapScrubberValue(
      raw,
      options.getMin(),
      options.getMax(),
      options.getStep(),
      options.getDecimals(),
    );
    commitExact(next);
  };

  const commitDirectValue = (raw: number) => {
    if (options.isDisabled() || !Number.isFinite(raw)) return;
    const next = clampDirectNumericValue(raw, options.getMin(), options.getMax());
    commitExact(next);
  };

  const revertInputDraft = () => {
    options.setInputDirty(false);
    options.setInputDraft(formatCurrent(options.getValue()));
  };

  const commitInputDraft = () => {
    if (!options.getInputDirty()) {
      options.setInputDraft(formatCurrent(options.getValue()));
      return;
    }
    const parsed = parseNumericInputText(options.getInputDraft());
    options.setInputDirty(false);
    if (parsed === null || options.isDisabled()) {
      options.setInputDraft(formatCurrent(options.getValue()));
      return;
    }
    const next = clampDirectNumericValue(parsed, options.getMin(), options.getMax());
    if (Math.abs(next - options.getValue()) > 1e-9) {
      options.onChange(next);
    }
    options.setInputDraft(formatCurrent(options.getValue()));
  };

  const clientXToSnappedValue = (clientX: number): number => {
    const el = options.getTrackEl();
    const fallback = options.getDragging() ? options.getPreviewValue() : options.getValue();
    if (!el) return fallback;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return fallback;
    const norm = clamp((clientX - rect.left) / rect.width, 0, 1);
    const raw = options.getMin() + norm * (options.getMax() - options.getMin());
    return snapScrubberValue(
      raw,
      options.getMin(),
      options.getMax(),
      options.getStep(),
      options.getDecimals(),
    );
  };

  const handleInputFocus = (e: FocusEvent & { currentTarget: HTMLInputElement }) => {
    options.setFocusedInput(true);
    options.setInputDirty(false);
    options.setInputDraft(formatCurrent(options.getValue()));
    e.currentTarget.select?.();
  };

  const handleInputChange = (raw: string) => {
    options.setInputDirty(true);
    options.setInputDraft(raw);
  };

  const handleInputBlur = () => {
    options.setFocusedInput(false);
    commitInputDraft();
  };

  const handleTrackPointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (options.isDisabled() || e.button !== 0) return;
    const active = getActiveEl();
    const inputEl = options.getInputEl();
    if (inputEl && (active === inputEl || options.getFocusedInput())) {
      options.setInputDirty(false);
      options.setFocusedInput(false);
      inputEl.blur?.();
    } else if (
      active
      && active !== e.currentTarget
      && typeof (active as HTMLElement).blur === 'function'
    ) {
      (active as HTMLElement).blur();
    }
    e.preventDefault();
    activePointerId = e.pointerId;
    const nextPreview = clientXToSnappedValue(e.clientX);
    options.setPreviewValue(nextPreview);
    options.setDragging(true);
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
    }
  };

  const handleTrackPointerMove = (e: PointerEvent) => {
    if (!options.getDragging() || activePointerId !== e.pointerId) return;
    const nextPreview = clientXToSnappedValue(e.clientX);
    options.setPreviewValue(nextPreview);
  };

  const handleTrackPointerUp = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    const trackEl = options.getTrackEl();
    const finalPreview = Number.isFinite(e.clientX) && trackEl && trackEl.getBoundingClientRect().width > 0
      ? clientXToSnappedValue(e.clientX)
      : options.getPreviewValue();
    activePointerId = null;
    options.setDragging(false);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
    }
    if (e.button === 0) {
      commitExact(finalPreview);
      options.setInputDraft(formatCurrent(options.getValue()));
    }
  };

  const handleTrackPointerCancel = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    options.setDragging(false);
    options.setPreviewValue(options.getValue());
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
    }
  };

  const handleTrackKeyDown = (e: KeyboardEvent) => {
    if (options.isDisabled()) return;
    const mult = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      commitExact(
        stepScrubberValue(
          options.getValue(),
          1,
          mult,
          options.getMin(),
          options.getMax(),
          options.getStep(),
          options.getDecimals(),
        ),
      );
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      commitExact(
        stepScrubberValue(
          options.getValue(),
          -1,
          mult,
          options.getMin(),
          options.getMax(),
          options.getStep(),
          options.getDecimals(),
        ),
      );
    } else if (e.key === 'Home') {
      e.preventDefault();
      commitDirectValue(options.getMin());
    } else if (e.key === 'End') {
      e.preventDefault();
      commitDirectValue(options.getMax());
    }
  };

  const handleInputKeyDown = (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    if (options.isDisabled()) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitInputDraft();
      e.currentTarget.blur?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revertInputDraft();
      e.currentTarget.blur?.();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      let base = options.getValue();
      if (options.getInputDirty()) {
        const parsed = parseNumericInputText(options.getInputDraft());
        if (parsed === null) {
          revertInputDraft();
          return;
        }
        base = parsed;
      }
      const mult = e.shiftKey ? 10 : 1;
      const dir: 1 | -1 = e.key === 'ArrowUp' ? 1 : -1;
      const next = stepScrubberValue(
        base,
        dir,
        mult,
        options.getMin(),
        options.getMax(),
        options.getStep(),
        options.getDecimals(),
      );
      options.setInputDirty(false);
      if (Math.abs(next - options.getValue()) > 1e-9) {
        options.onChange(next);
      }
      options.setInputDraft(formatCurrent(options.getValue()));
    }
  };

  return {
    commitSnappedValue,
    commitDirectValue,
    commitInputDraft,
    revertInputDraft,
    handleInputFocus,
    handleInputChange,
    handleInputBlur,
    handleInputKeyDown,
    handleTrackPointerDown,
    handleTrackPointerMove,
    handleTrackPointerUp,
    handleTrackPointerCancel,
    handleTrackKeyDown,
  };
}

export function NumericScrubber(props: NumericScrubberProps) {
  const [dragging, setDragging] = createSignal(false);
  const [previewValue, setPreviewValue] = createSignal(props.value);
  const [focusedInput, setFocusedInput] = createSignal(false);
  const [inputDraft, setInputDraft] = createSignal(
    formatScrubberValue(
      props.value,
      props.decimals ?? inferScrubberDecimals(props.step),
      props.min,
      props.max,
    ),
  );
  const [inputDirty, setInputDirty] = createSignal(false);

  let trackRef: HTMLDivElement | undefined;
  let inputRef: HTMLInputElement | undefined;

  const decimals = () => props.decimals ?? inferScrubberDecimals(props.step);
  const displayValue = () => (dragging() ? previewValue() : props.value);

  createEffect(() => {
    const val = displayValue();
    const dec = decimals();
    if (!focusedInput() || !inputDirty()) {
      setInputDraft(formatScrubberValue(val, dec, props.min, props.max));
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
    extractConflictInfo(props.path, props.feasibilitySlice, props.violations, bandModel().isDeepWater),
  );

  const isValueInfeasible = createMemo(() => {
    const slice = props.feasibilitySlice;
    if (slice) {
      if (bandModel().isDeepWater || slice.intervals.length === 0) return true;
      return !isParameterValueInSlice(slice, displayValue(), Math.max(1e-6, props.step * 1e-4));
    }
    return conflictInfo().hasViolation;
  });

  const showConflictHint = createMemo(() =>
    bandModel().isDeepWater || conflictInfo().hasViolation,
  );

  const controller = createNumericScrubberController({
    getValue: () => props.value,
    getMin: () => props.min,
    getMax: () => props.max,
    getStep: () => props.step,
    getDecimals: decimals,
    isDisabled: () => Boolean(props.disabled),
    onChange: (next) => props.onChange(next),
    getTrackEl: () => trackRef,
    getInputEl: () => inputRef,
    getDragging: dragging,
    setDragging,
    getPreviewValue: previewValue,
    setPreviewValue,
    getFocusedInput: focusedInput,
    setFocusedInput,
    getInputDraft: inputDraft,
    setInputDraft,
    getInputDirty: inputDirty,
    setInputDirty,
  });

  const handleTrackPointerDown = controller.handleTrackPointerDown;
  const handleTrackPointerMove = controller.handleTrackPointerMove;
  const handleTrackPointerUp = controller.handleTrackPointerUp;
  const handleTrackPointerCancel = controller.handleTrackPointerCancel;
  const handleTrackKeyDown = controller.handleTrackKeyDown;
  const handleInputKeyDown = controller.handleInputKeyDown;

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
      tabIndex={-1}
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
          ref={(el) => {
            trackRef = el;
          }}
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
                style={{ left: `${(baselinePct() ?? 0).toFixed(2)}%` }}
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
                  data-relief-value={bandModel().bestApproachValue?.toFixed(decimals()) ?? ''}
                  style={{ left: `${(bandModel().bestApproachPct ?? 0).toFixed(2)}%` }}
                />
              </Show>
            </Show>
          </div>
        </div>

        <div class={numWrapClass()}>
          <input
            ref={(el) => {
              inputRef = el;
            }}
            id={props.id ? `${props.id}-input` : undefined}
            type="text"
            inputMode="decimal"
            class="scrubber-num-input"
            aria-label={`${props.label} 数值输入`}
            disabled={props.disabled}
            value={inputDraft()}
            onFocus={controller.handleInputFocus}
            onInput={(e) => controller.handleInputChange(e.currentTarget.value)}
            onBlur={controller.handleInputBlur}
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
                    controller.commitSnappedValue(bandModel().bestApproachValue!);
                  }
                }}
              >
                移至 x*
              </button>
            </Show>
          </div>

          <Show when={bandModel().isDeepWater && conflictInfo().relevantViolations[0]?.message}>
            <div class="scrubber-conflict-msg">
              {conflictInfo().relevantViolations[0]?.message ?? ''}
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
