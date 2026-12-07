export {
  TauriBinaryChannel,
  finishDesktopSmoke,
  getDesktopHostInfo,
  isTauriDesktop,
  mapDesktopError,
  reportDesktopMilestone,
  tauriInvoke,
  tauriInvokeRaw,
  tauriListen,
  type DesktopHostInfo,
  type DesktopMilestonePayload,
  type DesktopMilestoneRecord,
  type TauriEventEnvelope,
  type TauriInvokeOptions,
} from './tauri-ipc';

export {
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
  TauriNativeSweepRunner,
  decodeSweepCellBatchFrame,
  decodeSweepFinalResultFrame,
  type DecodedSweepCellBatch,
  type NativeSweepRunner,
  type TauriNativeSweepRunnerOptions,
} from './native-sweep';

export {
  decodeOpenReplayBinaryResponse,
  openNativeReplayFile,
  openNativeSetupJson,
  saveNativeBinaryFile,
  saveNativeSweepParquet,
  type FileSaveResponse,
  type OpenReplayResponse,
  type OpenSetupJsonResponse,
} from './file-dialogs';

export {
  startDesktopSmokeDriverIfConfigured,
  type WorkbenchSmokeHost,
} from './smoke-driver';

export { solveEpisodeBundleTauri } from './episode-host';
