import {
  TauriNativeSweepRunner,
  isTauriDesktop,
  openNativeReplayFile,
  pushOscBaselineABinary,
  pushOscFullSnapshotBinary,
  pushOscLiveBatchBinary,
  saveNativeBinaryFile,
  sendOscControl,
} from '../../platform/desktop';
import type { FileSink } from '../../domain/ports/file-sink';
import type { OscBridgePort } from '../../domain/ports/osc-bridge';
import type { NativeSweepRunnerFactory } from '../../domain/ports/native-sweep';

/**
 * Composition-root adapter bridging `platform/desktop` native binary file I/O
 * to the pure domain `FileSink` port.
 */
export function createDesktopFileSink(): FileSink {
  return {
    get hasNativeDialog(): boolean {
      return isTauriDesktop();
    },
    saveBinary: (format, data, suggestedFileName, directPath) =>
      saveNativeBinaryFile(format, data, suggestedFileName, directPath),
    openReplayFile: (directPath) => openNativeReplayFile(directPath),
  };
}

/**
 * Composition-root adapter bridging `platform/desktop` binary oscilloscope IPC
 * to the pure domain `OscBridgePort`.
 */
export function createDesktopOscBridge(): OscBridgePort {
  return {
    isAvailable: () => isTauriDesktop(),
    pushLiveBatch: (words, sampleCount, reset, droppedCount) =>
      pushOscLiveBatchBinary(words, sampleCount, reset, droppedCount),
    pushFullSnapshot: (series, sourceMode) =>
      pushOscFullSnapshotBinary(series, sourceMode),
    pushBaselineA: (label, series) =>
      pushOscBaselineABinary(label, series),
    sendControl: (message) => sendOscControl(message),
  };
}

/**
 * Composition-root factory bridging `TauriNativeSweepRunner` to the pure domain
 * `NativeSweepRunnerFactory` port.
 */
export function createDesktopNativeSweepRunnerFactory(): NativeSweepRunnerFactory {
  return () => new TauriNativeSweepRunner();
}
