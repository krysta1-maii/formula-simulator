import { Show, createSignal } from 'solid-js';

export interface NumericScrubberProps {
  readonly id?: string;
  readonly label: string;
  readonly value: number;
  readonly baseline?: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly decimals?: number;
  readonly unit?: string;
  readonly disabled?: boolean;
  readonly onChange: (next: number) => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function inferDecimals(step: number): number {
  if (step >= 1) return 0;
  const s = String(step);
  const dot = s.indexOf('.');
  return dot >= 0 ? s.length - dot - 1 : 2;
}

function snapValue(raw: number, min: number, max: number, step: number, decimals: number): number {
  const snapped = Math.round(raw / step) * step;
  const clamped = clamp(snapped, min, max);
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

/**
 * Industrial square numeric drag-scrubber with baseline delta readout,
 * pointer-capture horizontal scrub (`Shift` fine 0.1×, `Alt` coarse 5×),
 * keyboard arrow stepping, and double-click direct numeric entry.
 */
export function NumericScrubber(props: NumericScrubberProps) {
  const [dragging, setDragging] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal('');
  let inputRef: HTMLInputElement | undefined;
  let dragStartX = 0;
  let dragStartVal = 0;
  let activePointerId: number | null = null;

  const decimals = () => props.decimals ?? inferDecimals(props.step);
  const pct = () => {
    const span = props.max - props.min;
    if (span <= 0) return 0;
    return clamp(((props.value - props.min) / span) * 100, 0, 100);
  };

  const delta = () => {
    if (props.baseline === undefined) return 0;
    return props.value - props.baseline;
  };

  const isChanged = () => Math.abs(delta()) > props.step * 0.25;

  const deltaText = () => {
    if (props.baseline === undefined || !isChanged()) return '—';
    const d = delta();
    return `${d > 0 ? '+' : ''}${d.toFixed(decimals())}`;
  };

  const commitDraft = () => {
    if (!editing()) return;
    const parsed = Number(draft().trim());
    setEditing(false);
    if (!Number.isFinite(parsed)) return;
    const next = snapValue(parsed, props.min, props.max, props.step, decimals());
    if (Math.abs(next - props.value) > 1e-9) {
      props.onChange(next);
    }
  };

  const enterEdit = () => {
    if (props.disabled) return;
    setDraft(props.value.toFixed(decimals()));
    setEditing(true);
    queueMicrotask(() => {
      inputRef?.focus();
      inputRef?.select();
    });
  };

  const handlePointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (props.disabled || editing() || e.button !== 0) return;
    activePointerId = e.pointerId;
    dragStartX = e.clientX;
    dragStartVal = props.value;
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (!dragging() || activePointerId !== e.pointerId) return;
    const dx = e.clientX - dragStartX;
    const span = props.max - props.min;
    const scale = e.shiftKey ? 0.1 : e.altKey ? 5 : 1;
    const deltaVal = (dx / 180) * span * scale;
    const next = snapValue(dragStartVal + deltaVal, props.min, props.max, props.step, decimals());
    if (Math.abs(next - props.value) > 1e-9) {
      props.onChange(next);
    }
  };

  const handlePointerUp = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore if pointer capture already released.
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (props.disabled || editing()) return;
    const mult = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      props.onChange(snapValue(props.value + props.step * mult, props.min, props.max, props.step, decimals()));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      props.onChange(snapValue(props.value - props.step * mult, props.min, props.max, props.step, decimals()));
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      enterEdit();
    } else if (e.key === 'Home') {
      e.preventDefault();
      props.onChange(props.min);
    } else if (e.key === 'End') {
      e.preventDefault();
      props.onChange(props.max);
    }
  };

  return (
    <div class="scrubber-row">
      <div class="scrubber-meta">
        <span class="scrubber-name">{props.label}</span>
        <span class={isChanged() ? 'scrubber-delta changed' : 'scrubber-delta'}>
          {deltaText()}
        </span>
      </div>
      <div
        id={props.id}
        class={dragging() ? 'scrubber-box dragging' : 'scrubber-box'}
        role="slider"
        tabIndex={props.disabled ? -1 : 0}
        aria-label={props.label}
        aria-valuemin={props.min}
        aria-valuemax={props.max}
        aria-valuenow={props.value}
        title="左右拖拽微调（Shift 精细 / Alt 快速 · 双击键盘输入）"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={handlePointerUp}
        onDblClick={enterEdit}
        onKeyDown={handleKeyDown}
      >
        <Show
          when={!editing()}
          fallback={
            <input
              ref={inputRef}
              type="text"
              class="scrubber-edit-input"
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onBlur={commitDraft}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitDraft();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditing(false);
                }
              }}
            />
          }
        >
          <span class="scrubber-arrows" aria-hidden="true">◂▸</span>
          <span class="scrubber-val">
            {props.value.toFixed(decimals())}
            <Show when={props.unit}>
              <span class="scrubber-unit">{props.unit}</span>
            </Show>
          </span>
        </Show>
        <div class="scrubber-bar" style={{ width: `${pct().toFixed(1)}%` }} />
      </div>
    </div>
  );
}
