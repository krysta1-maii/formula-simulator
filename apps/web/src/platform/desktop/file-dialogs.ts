import { ProtocolException } from '@fs01/protocol';
import { tauriInvoke, tauriInvokeRaw } from './tauri-ipc';

export interface FileSaveResponse {
  readonly saved: boolean;
  readonly path: string | null;
  readonly byteLength: number;
}

export interface OpenReplayResponse {
  readonly cancelled: boolean;
  readonly fileName: string | null;
  readonly data: ArrayBuffer | null;
}

export interface OpenSetupJsonResponse {
  readonly cancelled: boolean;
  readonly fileName: string | null;
  readonly text: string | null;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function decodeOpenReplayBinaryResponse(buffer: ArrayBuffer): OpenReplayResponse {
  if (buffer.byteLength < 5) {
    throw new ProtocolException('E_IO', 'Truncated open replay binary response');
  }
  const view = new DataView(buffer);
  const cancelled = view.getUint8(0) !== 0;
  if (cancelled) {
    return { cancelled: true, fileName: null, data: null };
  }
  const nameLen = view.getUint32(1, true);
  if (5 + nameLen > buffer.byteLength) {
    throw new ProtocolException('E_IO', 'Corrupted open replay filename length');
  }
  const fileName = textDecoder.decode(new Uint8Array(buffer, 5, nameLen));
  const data = buffer.slice(5 + nameLen);
  return { cancelled: false, fileName, data };
}

export async function openNativeReplayFile(directPath?: string): Promise<OpenReplayResponse> {
  const args: Record<string, unknown> = {};
  if (directPath !== undefined) args.directPath = directPath;
  const raw = await tauriInvoke<ArrayBuffer>('fs01_open_replay_file', args);
  if (!(raw instanceof ArrayBuffer)) {
    throw new ProtocolException('E_IO', 'Expected ArrayBuffer from fs01_open_replay_file');
  }
  return decodeOpenReplayBinaryResponse(raw);
}

export async function openNativeSetupJson(directPath?: string): Promise<OpenSetupJsonResponse> {
  const args: Record<string, unknown> = {};
  if (directPath !== undefined) args.directPath = directPath;
  return tauriInvoke<OpenSetupJsonResponse>('fs01_open_setup_json', args);
}

export async function saveNativeBinaryFile(
  format: 'fs01replay' | 'csv' | 'json' | 'png',
  data: Uint8Array | ArrayBuffer | string,
  suggestedFileName: string,
  directPath?: string,
): Promise<FileSaveResponse> {
  const bytes = typeof data === 'string'
    ? textEncoder.encode(data)
    : data instanceof Uint8Array
      ? data
      : new Uint8Array(data);

  const headers: Record<string, string> = {
    'x-fs01-format': format,
    'x-fs01-filename': encodeURIComponent(suggestedFileName),
  };
  if (directPath !== undefined) {
    headers['x-fs01-direct-path'] = encodeURIComponent(directPath);
  }
  return tauriInvokeRaw<FileSaveResponse>('fs01_save_binary_file', bytes, headers);
}

export async function saveNativeSweepParquet(
  runId: string,
  suggestedName?: string,
  directPath?: string,
): Promise<FileSaveResponse> {
  const args: Record<string, unknown> = { runId };
  if (suggestedName !== undefined) args.suggestedName = suggestedName;
  if (directPath !== undefined) args.directPath = directPath;
  return tauriInvoke<FileSaveResponse>('fs01_sweep_export_parquet', args);
}
