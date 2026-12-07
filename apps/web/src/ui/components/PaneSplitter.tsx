import { createEffect, onCleanup } from 'solid-js';
import { createAxisResizeDrag } from '../hooks/resize-drag';

export interface PaneSplitterProps {
  readonly id: string;
  readonly direction: 'column' | 'row';
  readonly label: string;
  readonly hint: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly defaultValue: number;
  readonly controls: string;
  readonly containerRef: () => HTMLElement | null | undefined;
  readonly onChange: (next: number) => void;
}

const KEY_STEP = 1;
const KEY_STEP_LARGE = 5;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function PaneSplitter(props: PaneSplitterProps) {
  const isColumn = () => props.direction === 'column';

  const clampValue = (value: number): number =>
    Math.min(props.max, Math.max(props.min, round1(value)));

  const drag = createAxisResizeDrag({
    axis: isColumn() ? 'x' : 'y',
    getStartValue: () => props.value,
    computeValue: (startValue, startCoord, currentCoord) => {
      const container = props.containerRef();
      const size = container ? (isColumn() ? container.clientWidth : container.clientHeight) : 0;
      if (size <= 0) return startValue;
      return clampValue(startValue + ((currentCoord - startCoord) / size) * 100);
    },
    onUpdate: (next) => props.onChange(next),
  });

  createEffect(() => {
    if (!drag.dragging()) return;
    const directionClass = isColumn() ? 'is-pane-resizing-col' : 'is-pane-resizing-row';
    document.body.classList.add('is-pane-resizing', directionClass);
    onCleanup(() => document.body.classList.remove('is-pane-resizing', directionClass));
  });

  const handlePointerDown = (event: PointerEvent) => {
    if (event.currentTarget instanceof HTMLElement) {
      event.currentTarget.focus({ preventScroll: true });
    }
    drag.onPointerDown(event);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const shrinkKey = isColumn() ? 'ArrowLeft' : 'ArrowUp';
    const growKey = isColumn() ? 'ArrowRight' : 'ArrowDown';
    let next: number;
    if (event.key === shrinkKey) next = props.value - step;
    else if (event.key === growKey) next = props.value + step;
    else if (event.key === 'Home') next = props.min;
    else if (event.key === 'End') next = props.max;
    else return;
    event.preventDefault();
    event.stopPropagation();
    props.onChange(clampValue(next));
  };

  return (
    <div
      id={props.id}
      class={`pane-splitter ${isColumn() ? 'is-column' : 'is-row'}${drag.dragging() ? ' is-dragging' : ''}`}
      role="separator"
      tabIndex={0}
      aria-orientation={isColumn() ? 'vertical' : 'horizontal'}
      aria-label={props.label}
      aria-valuenow={props.value}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-controls={props.controls}
      title={props.hint}
      onPointerDown={handlePointerDown}
      onDblClick={() => props.onChange(props.defaultValue)}
      onKeyDown={handleKeyDown}
    >
      <span class="pane-splitter-grip" aria-hidden="true" />
    </div>
  );
}
