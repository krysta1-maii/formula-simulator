import type { JSX } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench-types';
import { ParamSlider } from './ParamSlider';
import {
  PARAM_SLIDER_BY_ID,
  resolveParamSliderDefault,
  type ParamSliderId,
} from './param-metadata';

export interface BoundParamSliderProps {
  id: ParamSliderId;
  store: WorkbenchStore;
  extraRight?: JSX.Element | undefined;
  scaleLabels?: readonly [string, string, string] | undefined;
  onInput?: ((value: number) => void) | undefined;
  onPointerUp?: (() => void) | undefined;
}

export function BoundParamSlider(props: BoundParamSliderProps) {
  const s = props.store;
  const meta = () => PARAM_SLIDER_BY_ID[props.id];

  const currentValue = (): number => {
    const m = meta();
    switch (m.layer) {
      case 'spec':
        return s.spec()[m.id];
      case 'setup':
        return s.setup()[m.id];
      case 'condition':
        return s.condition()[m.id];
      case 'input':
        return s.input()[m.id];
    }
  };

  const defaultValue = (): number => resolveParamSliderDefault(props.id, s.spec().chassisPreset);

  const commitValue = (value: number, isReset: boolean): void => {
    if (props.onInput) {
      props.onInput(value);
      return;
    }
    const m = meta();
    switch (m.layer) {
      case 'spec':
        void s.updateSpec(
          !isReset && m.marksCustomChassis
            ? { [m.id]: value, chassisPreset: 'custom' }
            : { [m.id]: value },
        );
        return;
      case 'setup':
        void s.updateSetup({ [m.id]: value });
        return;
      case 'condition':
        void s.updateCondition({ [m.id]: value });
        return;
      case 'input':
        void s.updateInput({ [m.id]: value });
        return;
    }
  };

  return (
    <ParamSlider
      id={meta().id}
      param={meta().param}
      label={meta().label}
      note={meta().note}
      value={currentValue}
      defaultValue={defaultValue()}
      min={meta().min}
      max={meta().max}
      step={meta().step}
      format={meta().format}
      isPercent={meta().isPercent}
      scaleLabels={props.scaleLabels}
      extraRight={props.extraRight}
      onInput={(v) => commitValue(v, false)}
      onResetValue={(v) => commitValue(v, true)}
      onReset={() => s.showToast(`已恢复默认：${meta().resetLabel ?? meta().label}`)}
      onPointerUp={props.onPointerUp}
    />
  );
}
