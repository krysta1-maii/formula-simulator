export * from './sketch-plates';
export {
  addCurveKeyframe,
  applyWheelDispatch,
  clonePiecewiseCurve,
  deleteCurveKeyframe,
  evaluateCurveSegment,
  evaluatePiecewiseCurve,
  hydrateExcitationPreviewEstimate,
  invertPiecewiseCurve,
  isCornerEditableForDispatch,
  moveCurveKeyframe,
  resolveEditableCornerForDispatch,
  updateCurveSegment,
  type CurveEditLimits,
  type CurveEvaluation,
  type DistanceMapTermination,
  type ExcitationPreviewEstimate,
  type ExcitationPreviewEvaluator,
  type ExcitationPreviewResult,
  type PremapperPreviewSample,
} from '../machines/envelope';
export * from './preset-library';
export * from './episode-helpers';
export * from './source-mode';
export * from './types';
export * from './context';
