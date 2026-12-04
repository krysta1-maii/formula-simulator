export type BinaryFileFormat = 'fs01replay' | 'csv' | 'json' | 'png';

export interface FileSaveResult {
  readonly saved: boolean;
  readonly path: string | null;
  readonly byteLength: number;
}

export interface OpenedBinaryFile {
  readonly cancelled: boolean;
  readonly fileName: string | null;
  readonly data: ArrayBuffer | null;
}

/**
 * Pure domain port for binary file save/open dialogs (implemented by the
 * composition root on top of platform/desktop in desktop hosts).
 */
export interface FileSink {
  /** True when a native OS file dialog is available (e.g. Tauri desktop host). */
  readonly hasNativeDialog: boolean;
  saveBinary(
    format: BinaryFileFormat,
    data: Uint8Array | ArrayBuffer | string,
    suggestedFileName: string,
    directPath?: string,
  ): Promise<FileSaveResult>;
  openReplayFile?(directPath?: string): Promise<OpenedBinaryFile>;
}
