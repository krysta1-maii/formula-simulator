export const DEFAULT_NUMERIC_CHANGE_TOLERANCE = 1e-6;
export const DEFAULT_NUMERIC_COMMIT_EPSILON = 1e-9;

export interface NumericInputElementLike {
  value: string;
  blur?: () => void;
  select?: () => void;
}

export interface ControlledNumericInputOptions {
  readonly getValue: () => number;
  readonly getMin: () => number;
  readonly getMax: () => number;
  readonly getStep: () => number;
  readonly getDecimals: () => number;
  readonly isDisabled: () => boolean;
  readonly onCommit: (next: number) => void;
  readonly getInputEl?: () => NumericInputElementLike | null | undefined;
  readonly getFocused: () => boolean;
  readonly setFocused: (next: boolean) => void;
  readonly getDraft: () => string;
  readonly setDraft: (next: string) => void;
  readonly getDirty: () => boolean;
  readonly setDirty: (next: boolean) => void;
  readonly formatValue?: (value: number, decimals: number, min: number, max: number) => string;
  readonly commitEpsilon?: number;
}

export interface ControlledNumericInputSync {
  readonly formatCurrent: (value?: number) => string;
  readonly commitExactValue: (next: number) => boolean;
  readonly commitSnappedValue: (raw: number) => number | null;
  readonly commitDirectValue: (raw: number) => number | null;
  readonly commitSteppedValue: (direction: 1 | -1, multiplier?: number, baseOverride?: number) => number | null;
  readonly commitInputDraft: (inputEl?: NumericInputElementLike | null) => boolean;
  readonly revertInputDraft: (inputEl?: NumericInputElementLike | null) => void;
  readonly handleInputFocus: (e: FocusEvent & { currentTarget: NumericInputElementLike }) => void;
  readonly handleInputChange: (raw: string) => void;
  readonly handleInputBlur: (e?: { currentTarget?: NumericInputElementLike | null }) => void;
  readonly handleInputKeyDown: (e: KeyboardEvent & { currentTarget: NumericInputElementLike }) => void;
}

export interface CommitNumericInputElementOptions {
  readonly input: NumericInputElementLike;
  readonly getValue: () => number;
  readonly apply: (parsed: number) => void;
  readonly formatValue?: (value: number) => string;
  readonly isDisabled?: () => boolean;
  readonly commitEpsilon?: number;
}

export interface NumericInputElementKeyDownOptions {
  readonly getValue: () => number;
  readonly apply?: (parsed: number) => void;
  readonly formatValue?: (value: number) => string;
  readonly isDisabled?: () => boolean;
  readonly commitEpsilon?: number;
}

function clampRaw(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

export function inferNumericDecimals(step: number): number {
  if (!Number.isFinite(step) || step >= 1) return 0;
  const text = String(step);
  const dot = text.indexOf('.');
  return dot >= 0 ? text.length - dot - 1 : 2;
}

export function parseNumericInputText(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function clampDirectNumericValue(raw: number, min: number, max: number): number {
  if (!Number.isFinite(raw)) {
    const fallback = clampRaw(min, min, max);
    return Object.is(fallback, -0) ? 0 : fallback;
  }
  const clamped = clampRaw(raw, min, max);
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function formatNumericValue(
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
        inferNumericDecimals(min),
        inferNumericDecimals(max),
        1,
      );
      return safeVal.toFixed(Math.min(6, extra));
    }
  }
  return fixed;
}

export function formatPlainNumericValue(value: number): string {
  if (!Number.isFinite(value)) return '';
  return String(Object.is(value, -0) ? 0 : value);
}

export function snapNumericValue(
  raw: number,
  min: number,
  max: number,
  step: number,
  decimals: number,
): number {
  if (!Number.isFinite(raw)) {
    const fallback = clampRaw(min, min, max);
    return Object.is(fallback, -0) ? 0 : fallback;
  }
  if (raw <= min) {
    return Object.is(min, -0) ? 0 : min;
  }
  if (raw >= max) {
    return Object.is(max, -0) ? 0 : max;
  }
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const snapped = Math.round(raw / safeStep) * safeStep;
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  const rounded = Math.round(snapped * factor) / factor;
  const clamped = clampRaw(rounded, min, max);
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function stepNumericValue(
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
  const clamped = clampRaw(rounded, min, max);
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function isChanged(
  current: number,
  baseline: number | undefined,
  tolerance: number = DEFAULT_NUMERIC_CHANGE_TOLERANCE,
): boolean {
  if (baseline === undefined) return false;
  if (!Number.isFinite(current) || !Number.isFinite(baseline)) return false;
  const safeTol = Number.isFinite(tolerance) && tolerance >= 0
    ? tolerance
    : DEFAULT_NUMERIC_CHANGE_TOLERANCE;
  return Math.abs(current - baseline) > safeTol;
}

export function syncInputElementValue(
  input: NumericInputElementLike | null | undefined,
  formatted: string,
): void {
  if (!input) return;
  input.value = formatted;
}

export function commitNumericInputElement(
  options: CommitNumericInputElementOptions,
): boolean {
  const format = options.formatValue ?? formatPlainNumericValue;
  const epsilon = options.commitEpsilon ?? DEFAULT_NUMERIC_COMMIT_EPSILON;
  const parsed = parseNumericInputText(options.input.value);
  if (parsed === null || options.isDisabled?.()) {
    syncInputElementValue(options.input, format(options.getValue()));
    return false;
  }
  const before = options.getValue();
  if (Math.abs(parsed - before) > epsilon) {
    options.apply(parsed);
  }
  syncInputElementValue(options.input, format(options.getValue()));
  return true;
}

export function handleNumericInputElementKeyDown(
  e: KeyboardEvent & { currentTarget: NumericInputElementLike },
  options: NumericInputElementKeyDownOptions,
): void {
  const format = options.formatValue ?? formatPlainNumericValue;
  if (e.key === 'Enter') {
    if (options.apply) {
      e.preventDefault();
      commitNumericInputElement({
        input: e.currentTarget,
        getValue: options.getValue,
        apply: options.apply,
        ...(options.formatValue ? { formatValue: options.formatValue } : {}),
        ...(options.isDisabled ? { isDisabled: options.isDisabled } : {}),
        ...(options.commitEpsilon !== undefined ? { commitEpsilon: options.commitEpsilon } : {}),
      });
      e.currentTarget.blur?.();
    } else if (parseNumericInputText(e.currentTarget.value) === null) {
      e.preventDefault();
      syncInputElementValue(e.currentTarget, format(options.getValue()));
    }
  } else if (e.key === 'Escape') {
    e.preventDefault();
    syncInputElementValue(e.currentTarget, format(options.getValue()));
    e.currentTarget.blur?.();
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    if (parseNumericInputText(e.currentTarget.value) === null) {
      e.preventDefault();
      syncInputElementValue(e.currentTarget, format(options.getValue()));
    }
  }
}

export function createControlledNumericInputSync(
  options: ControlledNumericInputOptions,
): ControlledNumericInputSync {
  const epsilon = options.commitEpsilon ?? DEFAULT_NUMERIC_COMMIT_EPSILON;
  const formatFn = options.formatValue ?? formatNumericValue;

  const formatCurrent = (value: number = options.getValue()): string =>
    formatFn(value, options.getDecimals(), options.getMin(), options.getMax());

  const syncDomAndDraft = (inputEl?: NumericInputElementLike | null): string => {
    const formatted = formatCurrent(options.getValue());
    options.setDraft(formatted);
    syncInputElementValue(inputEl ?? options.getInputEl?.(), formatted);
    return formatted;
  };

  const commitExactValue = (next: number): boolean => {
    if (options.isDisabled() || !Number.isFinite(next)) return false;
    if (Math.abs(next - options.getValue()) > epsilon) {
      options.onCommit(next);
      return true;
    }
    return false;
  };

  const commitSnappedValue = (raw: number): number | null => {
    if (options.isDisabled() || !Number.isFinite(raw)) return null;
    const next = snapNumericValue(
      raw,
      options.getMin(),
      options.getMax(),
      options.getStep(),
      options.getDecimals(),
    );
    commitExactValue(next);
    return next;
  };

  const commitDirectValue = (raw: number): number | null => {
    if (options.isDisabled() || !Number.isFinite(raw)) return null;
    const next = clampDirectNumericValue(raw, options.getMin(), options.getMax());
    commitExactValue(next);
    return next;
  };

  const commitSteppedValue = (
    direction: 1 | -1,
    multiplier = 1,
    baseOverride?: number,
  ): number | null => {
    if (options.isDisabled()) return null;
    const base = baseOverride !== undefined && Number.isFinite(baseOverride)
      ? baseOverride
      : options.getValue();
    const next = stepNumericValue(
      base,
      direction,
      multiplier,
      options.getMin(),
      options.getMax(),
      options.getStep(),
      options.getDecimals(),
    );
    commitExactValue(next);
    return next;
  };

  const revertInputDraft = (inputEl?: NumericInputElementLike | null): void => {
    options.setDirty(false);
    syncDomAndDraft(inputEl);
  };

  const commitInputDraft = (inputEl?: NumericInputElementLike | null): boolean => {
    if (!options.getDirty()) {
      syncDomAndDraft(inputEl);
      return false;
    }
    const parsed = parseNumericInputText(options.getDraft());
    options.setDirty(false);
    if (parsed === null || options.isDisabled()) {
      syncDomAndDraft(inputEl);
      return false;
    }
    const next = clampDirectNumericValue(parsed, options.getMin(), options.getMax());
    commitExactValue(next);
    syncDomAndDraft(inputEl);
    return true;
  };

  const handleInputFocus = (e: FocusEvent & { currentTarget: NumericInputElementLike }): void => {
    options.setFocused(true);
    options.setDirty(false);
    syncDomAndDraft(e.currentTarget);
    e.currentTarget.select?.();
  };

  const handleInputChange = (raw: string): void => {
    options.setDirty(true);
    options.setDraft(raw);
  };

  const handleInputBlur = (e?: { currentTarget?: NumericInputElementLike | null }): void => {
    options.setFocused(false);
    commitInputDraft(e?.currentTarget);
  };

  const handleInputKeyDown = (e: KeyboardEvent & { currentTarget: NumericInputElementLike }): void => {
    if (options.isDisabled()) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitInputDraft(e.currentTarget);
      e.currentTarget.blur?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revertInputDraft(e.currentTarget);
      e.currentTarget.blur?.();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      let base = options.getValue();
      if (options.getDirty()) {
        const parsed = parseNumericInputText(options.getDraft());
        if (parsed === null) {
          revertInputDraft(e.currentTarget);
          return;
        }
        base = parsed;
      }
      const mult = e.shiftKey ? 10 : 1;
      const dir: 1 | -1 = e.key === 'ArrowUp' ? 1 : -1;
      options.setDirty(false);
      commitSteppedValue(dir, mult, base);
      syncDomAndDraft(e.currentTarget);
    }
  };

  return {
    formatCurrent,
    commitExactValue,
    commitSnappedValue,
    commitDirectValue,
    commitSteppedValue,
    commitInputDraft,
    revertInputDraft,
    handleInputFocus,
    handleInputChange,
    handleInputBlur,
    handleInputKeyDown,
  };
}
