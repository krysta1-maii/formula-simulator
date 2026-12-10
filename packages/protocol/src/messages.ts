export const PROTOCOL_VERSION = 6 as const;

export const FS01_REPLAY_MAGIC = 'FS01RPL6' as const;
export const FS01_REPLAY_MAGIC_BYTES = Object.freeze([
  0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x36,
] as const);
export const GZIP_MAGIC_BYTES = Object.freeze([0x1f, 0x8b] as const);
export const FS01_REPLAY_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const EPISODE_REPLAY_MAX_SAMPLES = 6001 as const;

export type ReplayContainerFormat = 'raw' | 'gzip' | 'unknown';

export function detectReplayContainerFormat(bytes: Uint8Array): ReplayContainerFormat {
  if (
    bytes.byteLength >= 2
    && bytes[0] === GZIP_MAGIC_BYTES[0]
    && bytes[1] === GZIP_MAGIC_BYTES[1]
  ) {
    return 'gzip';
  }
  if (bytes.byteLength >= FS01_REPLAY_MAGIC_BYTES.length) {
    let match = true;
    for (let i = 0; i < FS01_REPLAY_MAGIC_BYTES.length; i += 1) {
      if (bytes[i] !== FS01_REPLAY_MAGIC_BYTES[i]) {
        match = false;
        break;
      }
    }
    if (match) return 'raw';
  }
  return 'unknown';
}
