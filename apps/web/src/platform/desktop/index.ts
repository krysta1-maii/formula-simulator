export {
  TauriBinaryChannel,
  finishDesktopSmoke,
  getDesktopHostInfo,
  isDetachedOscilloscopeWindow,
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
  OSC_CONTROL_EVENT,
  OSC_DETACHED_EVENT,
  OSC_FRAME_BASELINE_A,
  OSC_FRAME_FULL_SNAPSHOT,
  OSC_FRAME_LIVE_BATCH,
  closeDetachedOscWindow,
  decodeOscBinaryFrame,
  getOscBridgeStats,
  listenOscControl,
  listenOscDetached,
  openDetachedOscWindow,
  packSeriesChronologicalBytes,
  pushOscBaselineABinary,
  pushOscFullSnapshotBinary,
  pushOscLiveBatchBinary,
  sendOscControl,
  subscribeOscBinaryChannel,
  type DecodedOscBinaryFrame,
  type OscBottomPanelSyncMode,
  type OscBridgeStats,
  type OscCaliperSyncRange,
  type OscControlMessage,
  type OscControlState,
  type OscLaneSyncDescriptor,
  type OscSubscribeAck,
} from './osc-bridge';

export {
  DETACHED_FRICTION_SNAPSHOT_INTERVAL_MS,
  DETACHED_SUMMARY_REFRESH_INTERVAL_MS,
  createDetachedOscilloscopeController,
  type DetachedOscBridgeDeps,
  type DetachedOscControllerOptions,
  type DetachedOscilloscopeController,
} from './detached-osc-controller';
export {
  startDesktopSmokeDriverIfConfigured,
  type WorkbenchSmokeHost,
} from './smoke-driver';
