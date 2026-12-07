import { createEffect, onCleanup } from 'solid-js';
import { createAxisResizeDrag } from '../hooks/resize-drag';

export interface PaneSplitterProps {
  readonly id: string;
  /** `column`：竖向分割线，分隔左右分区；`row`：横向分割线，分隔上下分区。 */
  readonly direction: 'column' | 'row';
  /** 无障碍名称，例如「3D 台架与调校工作台高度分割线」。 */
  readonly label: string;
  /** 悬停提示。 */
  readonly hint: string;
  /** 分割线之前那个分区所占百分比（宽度或高度）。 */
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly defaultValue: number;
  /** 被分割的两个分区 id，供 `aria-controls` 引用。 */
  readonly controls: string;
  /** 承载两个分区的容器，用于把指针位移换算成百分比。 */
  readonly containerRef: () => HTMLElement | null | undefined;
  readonly onChange: (next: number) => void;
}

const KEY_STEP = 1;
const KEY_STEP_LARGE = 5;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 两个分区之间的可拖动分割线：
 * - 指针拖动：按容器尺寸把位移换算为百分比，逐帧实时更新（`createAxisResizeDrag`）；
 * - 键盘：方向键 ±1%，Shift+方向键 ±5%，Home / End 到最小 / 最大；
 * - 双击：恢复默认比例。
 */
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
      // 分割线位于前一个分区的末端（竖向分割线在左列右缘，横向分割线在 3D 区下缘）：
      // 指针向正方向移动多少，前一个分区就增大多少，分割线随之同向移动。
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
    // 方向键与拖动一致：分割线朝哪个方向移动，前一个分区就朝哪个方向增减。
    const shrinkKey = isColumn() ? 'ArrowLeft' : 'ArrowUp';
    const growKey = isColumn() ? 'ArrowRight' : 'ArrowDown';
    let next: number;
    if (event.key === shrinkKey) next = props.value - step;
    else if (event.key === growKey) next = props.value + step;
    else if (event.key === 'Home') next = props.min;
    else if (event.key === 'End') next = props.max;
    else return;
    // 阻止冒泡到全局快捷键（例如方向键触发的单步回放）。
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
