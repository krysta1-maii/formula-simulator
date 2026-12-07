import {
  TauriNativeSweepRunner,
  isTauriDesktop,
  openNativeReplayFile,
  saveNativeBinaryFile,
} from '../../platform/desktop';
import type { FileSink } from '../../domain/ports/file-sink';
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
 * Composition-root factory bridging `TauriNativeSweepRunner` to the pure domain
 * `NativeSweepRunnerFactory` port.
 */
export function createDesktopNativeSweepRunnerFactory(): NativeSweepRunnerFactory {
  return () => new TauriNativeSweepRunner();
}
