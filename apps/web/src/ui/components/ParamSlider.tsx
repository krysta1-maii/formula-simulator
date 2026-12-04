import { Show, createSignal, type JSX } from 'solid-js';
import type { StaticParamReadout } from './panel-readouts';

export interface ParamSliderProps {
  id: string;
  param?: string | undefined;
  label: string;
  note?: string | undefined;
  desc?: string | undefined;
  value: () => number;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  isPercent?: boolean | undefined;
  isModified?: (() => boolean) | undefined;
  response?: (() => StaticParamReadout | null) | undefined;
  scaleLabels?: readonly [string, string, string] | undefined;
  extraRight?: JSX.Element | undefined;
  onInput: (value: number) => void;
  onResetValue?: ((defaultValue: number) => void) | undefined;
  onReset?: ((defaultValue: number) => void) | undefined;
  onPointerUp?: (() => void) | undefined;
}

function clampValue(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function ParamSlider(props: ParamSliderProps) {
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal('');
  const [tipHovered, setTipHovered] = createSignal(false);
  const [tipPinned, setTipPinned] = createSignal(false);
  let editInputRef: HTMLInputElement | undefined;
  let outputRef: HTMLOutputElement | undefined;

  const tipVisible = () => Boolean(props.desc) && (tipHovered() || tipPinned());

  const fillPercent = () => {
    const span = props.max - props.min;
    if (span <= 0) return '0%';
    const pct = clampValue(((props.value() - props.min) / span) * 100, 0, 100);
    return `${pct.toFixed(2)}%`;
  };

  const openEditor = () => {
    const raw = props.value();
    setDraft(props.isPercent ? String(Math.round(raw * 100)) : String(Number(raw.toFixed(4))));
    setEditing(true);
    queueMicrotask(() => {
      editInputRef?.focus();
      editInputRef?.select();
    });
  };

  const commitEditor = (apply: boolean) => {
    if (!editing()) return;
    setEditing(false);
    if (!apply) return;
    const trimmed = draft().trim();
    const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    const mapped = props.isPercent ? parsed / 100 : parsed;
    const clamped = clampValue(mapped, props.min, props.max);
    props.onInput(clamped);
  };

  const handleRangeInput: JSX.EventHandler<HTMLInputElement, InputEvent> = (event) => {
    const next = Number(event.currentTarget.value);
    if (Number.isFinite(next)) {
      props.onInput(clampValue(next, props.min, props.max));
    }
  };

  const handleDoubleClick = () => {
    const resetVal = props.defaultValue;
    if (props.onResetValue) {
      props.onResetValue(resetVal);
    } else {
      props.onInput(resetVal);
    }
    props.onReset?.(resetVal);
  };

  return (
    <div class={props.isModified?.() ? 'control is-modified' : 'control'}>
      <div class="control-head">
        <div class="control-label-wrap">
          <label for={props.id}>
            {props.label}
            <Show when={props.note}>
              {' '}
              <span class="label-note">{props.note}</span>
            </Show>
          </label>
          <Show when={props.desc}>
            {(desc) => (
              <button
                type="button"
                class={tipPinned() ? 'param-tip-trigger is-active' : 'param-tip-trigger'}
                aria-label={`${props.label} 物理含义说明`}
                aria-expanded={tipVisible()}
                aria-describedby={`${props.id}Tip`}
                title={desc()}
                onMouseEnter={() => setTipHovered(true)}
                onMouseLeave={() => setTipHovered(false)}
                onFocus={() => setTipHovered(true)}
                onBlur={() => setTipHovered(false)}
                onClick={() => setTipPinned((prev) => !prev)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setTipHovered(false);
                    setTipPinned(false);
                  }
                }}
              >
                ?
              </button>
            )}
          </Show>
        </div>
        <div class="control-head-right">
          {props.extraRight}
          <Show
            when={editing()}
            fallback={
              <output
                ref={outputRef}
                id={`${props.id}Out`}
                for={props.id}
                class="param-output"
                tabIndex={0}
                role="button"
                title="点击或按回车键入精确数值，双击滑块恢复默认"
                aria-label={`${props.label} 当前值 ${props.format(props.value())}，点击输入数值`}
                onClick={openEditor}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    openEditor();
                  }
                }}
              >
                {props.format(props.value())}
              </output>
            }
          >
            <input
              ref={editInputRef}
              type="number"
              class="inline-num-edit"
              aria-label={`编辑 ${props.label}`}
              min={props.isPercent ? 0 : props.min}
              max={props.isPercent ? 100 : props.max}
              step={props.isPercent ? 1 : props.step}
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onBlur={() => commitEditor(true)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitEditor(true);
                  outputRef?.focus({ preventScroll: true });
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  commitEditor(false);
                  outputRef?.focus({ preventScroll: true });
                }
              }}
            />
          </Show>
        </div>
      </div>

      <input
        type="range"
        id={props.id}
        data-param={props.param ?? props.id}
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value()}
        aria-valuetext={props.format(props.value())}
        style={{ '--fill': fillPercent() }}
        onInput={handleRangeInput}
        onDblClick={handleDoubleClick}
        onPointerUp={() => props.onPointerUp?.()}
      />

      <Show when={props.response?.()}>
        {(readout) => (
          <div class="param-resp">
            <span class="param-resp-label">{readout().label}</span>
            <span class="param-resp-val">{readout().value}</span>
          </div>
        )}
      </Show>

      <Show when={props.desc}>
        {(desc) => (
          <div
            id={`${props.id}Tip`}
            role="tooltip"
            class={tipVisible() ? 'param-tip is-visible' : 'param-tip'}
          >
            {desc()}
          </div>
        )}
      </Show>

      <Show when={props.scaleLabels}>
        {(labels) => (
          <div class="range-scale">
            <span>{labels()[0]}</span>
            <span>{labels()[1]}</span>
            <span>{labels()[2]}</span>
          </div>
        )}
      </Show>
    </div>
  );
}
