import { ProtocolException } from '@fs01/protocol';
import {
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  type OscilloscopeChannelGroupId,
  type OscilloscopeSeries,
} from '@fs01/oscilloscope';
import {
  TauriBinaryChannel,
  tauriInvoke,
  tauriInvokeRaw,
  tauriListen,
} from './tauri-ipc';

export const OSC_FRAME_LIVE_BATCH = 0x01;
export const OSC_FRAME_FULL_SNAPSHOT = 0x02;
export const OSC_FRAME_BASELINE_A = 0x03;

export const OSC_CONTROL_EVENT = 'fs01:osc-control';
export const OSC_DETACHED_EVENT = 'fs01:osc-detached';

const SAMPLE_BYTES = OSCILLOSCOPE_SAMPLE_STRIDE * 8;
const textDecoder = new TextDecoder();

export interface OscLaneSyncDescriptor {
  readonly id: string;
  readonly groupId: OscilloscopeChannelGroupId;
}

export interface OscCaliperSyncRange {
  readonly t1: number;
  readonly t2: number;
}

export type OscBottomPanelSyncMode = 'friction' | 'gg';

export interface OscControlState {
  readonly channelGroup: OscilloscopeChannelGroupId;
  readonly units: 'N' | 'kg';
  readonly cursorIndex: number | null;
  readonly compareEnabled: boolean;
  readonly running: boolean;
  readonly isReplay: boolean;
  readonly sourceMode: 'live' | 'file';
  readonly lanes?: readonly OscLaneSyncDescriptor[];
  readonly comparePresetIds?: readonly string[];
  readonly deltaMode?: boolean;
  readonly caliperRange?: OscCaliperSyncRange | null;
  readonly bottomPanelMode?: OscBottomPanelSyncMode;
  readonly activeFlagTimeSec?: number | null;
}

export interface OscControlMessage {
  readonly sourceWindow: 'main' | 'oscilloscope';
  readonly action:
    | 'sync-state'
    | 'channel-group'
    | 'cursor'
    | 'clear-cursor'
    | 'return-to-live'
    | 'pin-baseline-a'
    | 'clear-baseline-a'
    | 'compare-enabled'
    | 'units'
    | 'lanes'
    | 'compare-presets'
    | 'delta-mode'
    | 'caliper-range'
    | 'clear-caliper'
    | 'bottom-panel-mode'
    | 'jump-to-flag'
    | 'clear-flag';
  readonly channelGroup?: OscilloscopeChannelGroupId;
  readonly units?: 'N' | 'kg';
  readonly cursorIndex?: number | null;
  readonly compareEnabled?: boolean;
  readonly running?: boolean;
  readonly isReplay?: boolean;
  readonly sourceMode?: 'live' | 'file';
  readonly lanes?: readonly OscLaneSyncDescriptor[];
  readonly comparePresetIds?: readonly string[];
  readonly deltaMode?: boolean;
  readonly caliperRange?: OscCaliperSyncRange | null;
  readonly bottomPanelMode?: OscBottomPanelSyncMode;
  readonly activeFlagTimeSec?: number | null;
}

export interface OscSubscribeAck {
  readonly subscriberId: number;
  readonly controlState: OscControlState;
  readonly ringCount: number;
  readonly baselineCount: number;
}

export interface OscBridgeStats {
  readonly ringCount: number;
  readonly baselineCount: number;
  readonly subscriberCount: number;
  readonly detached: boolean;
  readonly binaryFramesSent: number;
  readonly binaryBytesSent: number;
}

export type DecodedOscBinaryFrame =
  | {
      readonly kind: 'live-batch';
      readonly reset: boolean;
      readonly sampleCount: number;
      readonly droppedCount: number;
      readonly words: Float64Array;
    }
  | {
      readonly kind: 'full-snapshot';
      readonly sourceMode: 'live' | 'file';
      readonly sampleCount: number;
      readonly droppedTotal: number;
      readonly words: Float64Array;
    }
  | {
      readonly kind: 'baseline-a';
      readonly label: string;
      readonly sampleCount: number;
      readonly words: Float64Array;
    };

/**
 * Decodes a pure binary oscilloscope frame received over Tauri v2 `ipc::Channel`.
 * Zero JSON float serialization (Contract §8.6.3).
 */
export function decodeOscBinaryFrame(buffer: ArrayBuffer): DecodedOscBinaryFrame {
  if (buffer.byteLength < 8) {
    throw new ProtocolException('E_INTERNAL', 'Truncated oscilloscope binary frame');
  }
  const view = new DataView(buffer);
  const tag = view.getUint8(0);

  if (tag === OSC_FRAME_LIVE_BATCH) {
    if (buffer.byteLength < 16) {
      throw new ProtocolException('E_INTERNAL', 'Truncated osc live-batch header');
    }
    const reset = view.getUint8(1) !== 0;
    const sampleCount = view.getUint32(4, true);
    const droppedCount = view.getUint32(8, true);
    const expectedBytes = 16 + sampleCount * SAMPLE_BYTES;
    if (buffer.byteLength < expectedBytes) {
      throw new ProtocolException('E_INTERNAL', 'Truncated osc live-batch payload');
    }
    const words = new Float64Array(buffer, 16, sampleCount * OSCILLOSCOPE_SAMPLE_STRIDE);
    return { kind: 'live-batch', reset, sampleCount, droppedCount, words };
  }

  if (tag === OSC_FRAME_FULL_SNAPSHOT) {
    if (buffer.byteLength < 16) {
      throw new ProtocolException('E_INTERNAL', 'Truncated osc full-snapshot header');
    }
    const sourceMode = view.getUint8(1) === 1 ? 'file' : 'live';
    const sampleCount = view.getUint32(4, true);
    const droppedLo = view.getUint32(8, true);
    const droppedHi = view.getUint32(12, true);
    const droppedTotal = droppedLo + droppedHi * 0x1_0000_0000;
    const expectedBytes = 16 + sampleCount * SAMPLE_BYTES;
    if (buffer.byteLength < expectedBytes) {
      throw new ProtocolException('E_INTERNAL', 'Truncated osc full-snapshot payload');
    }
    const words = new Float64Array(buffer, 16, sampleCount * OSCILLOSCOPE_SAMPLE_STRIDE);
    return { kind: 'full-snapshot', sourceMode, sampleCount, droppedTotal, words };
  }

  if (tag === OSC_FRAME_BASELINE_A) {
    const labelLen = view.getUint16(2, true);
    const sampleCount = view.getUint32(4, true);
    const paddedHeader = (8 + labelLen + 7) & ~7;
    const expectedBytes = paddedHeader + sampleCount * SAMPLE_BYTES;
    if (buffer.byteLength < expectedBytes) {
      throw new ProtocolException('E_INTERNAL', 'Truncated osc baseline-a payload');
    }
    const label = labelLen > 0 ? textDecoder.decode(new Uint8Array(buffer, 8, labelLen)) : '';
    const words = sampleCount > 0
      ? new Float64Array(buffer, paddedHeader, sampleCount * OSCILLOSCOPE_SAMPLE_STRIDE)
      : new Float64Array(0);
    return { kind: 'baseline-a', label, sampleCount, words };
  }

  throw new ProtocolException('E_INTERNAL', `Unknown osc binary frame tag ${tag}`);
}

/** Packs a circular `OscilloscopeSeries` chronologically into a contiguous `Uint8Array`. */
export function packSeriesChronologicalBytes(series: OscilloscopeSeries): Uint8Array {
  const count = Math.min(series.count, OSCILLOSCOPE_CAPACITY);
  if (count === 0) return new Uint8Array(0);
  const out = new Float64Array(count * OSCILLOSCOPE_SAMPLE_STRIDE);
  const cap = series.capacity;
  const first = Math.min(count, cap - series.head);
  const firstWords = first * OSCILLOSCOPE_SAMPLE_STRIDE;
  out.set(
    series.words.subarray(series.head * OSCILLOSCOPE_SAMPLE_STRIDE, series.head * OSCILLOSCOPE_SAMPLE_STRIDE + firstWords),
    0,
  );
  const second = count - first;
  if (second > 0) {
    out.set(series.words.subarray(0, second * OSCILLOSCOPE_SAMPLE_STRIDE), firstWords);
  }
  return new Uint8Array(out.buffer);
}

/** Sends a `100 Hz × 72 f64` live batch to the Tauri host ring via `InvokeBody::Raw`. */
export async function pushOscLiveBatchBinary(
  words: Float64Array,
  sampleCount: number,
  reset: boolean,
  dropped: number,
): Promise<number> {
  const byteLen = sampleCount * SAMPLE_BYTES;
  const bytes = new Uint8Array(words.buffer, words.byteOffset, byteLen);
  return tauriInvokeRaw<number>('fs01_osc_push_binary', bytes, {
    'x-fs01-osc-kind': 'live-batch',
    'x-fs01-reset': reset ? '1' : '0',
    'x-fs01-dropped': String(Math.max(0, Math.trunc(dropped))),
  });
}

/** Sends a full chronological ring snapshot (up to `6,000 × 72 f64 = 3,456,000 B`) via `InvokeBody::Raw`. */
export async function pushOscFullSnapshotBinary(
  series: OscilloscopeSeries,
  sourceMode: 'live' | 'file',
): Promise<number> {
  const bytes = packSeriesChronologicalBytes(series);
  return tauriInvokeRaw<number>('fs01_osc_push_binary', bytes, {
    'x-fs01-osc-kind': 'full-snapshot',
    'x-fs01-source': sourceMode,
  });
}

/** Sends Pin A baseline waveform (`InvokeBody::Raw`; empty clears Pin A). */
export async function pushOscBaselineABinary(
  label: string,
  series: OscilloscopeSeries | null,
): Promise<number> {
  const bytes = series ? packSeriesChronologicalBytes(series) : new Uint8Array(0);
  return tauriInvokeRaw<number>('fs01_osc_push_binary', bytes, {
    'x-fs01-osc-kind': 'baseline-a',
    'x-fs01-label': encodeURIComponent(label),
  });
}

/** Sends a lightweight scalar control message between main and detached oscilloscope windows. */
export async function sendOscControl(message: OscControlMessage): Promise<void> {
  await tauriInvoke('fs01_osc_send_control', { message });
}

export async function openDetachedOscWindow(): Promise<boolean> {
  return tauriInvoke<boolean>('fs01_osc_open_window');
}

export async function closeDetachedOscWindow(): Promise<boolean> {
  return tauriInvoke<boolean>('fs01_osc_close_window');
}

export async function getOscBridgeStats(): Promise<OscBridgeStats> {
  return tauriInvoke<OscBridgeStats>('fs01_osc_get_stats');
}

export async function listenOscControl(
  handler: (msg: OscControlMessage) => void,
): Promise<() => Promise<void>> {
  return tauriListen<OscControlMessage>(OSC_CONTROL_EVENT, handler);
}

export async function listenOscDetached(
  handler: (payload: { detached: boolean }) => void,
): Promise<() => Promise<void>> {
  return tauriListen<{ detached: boolean }>(OSC_DETACHED_EVENT, handler);
}

/**
 * Subscribes a detached oscilloscope window to the host binary `ipc::Channel`.
 * Immediately receives the full ring snapshot and Pin A baseline as binary frames.
 */
export async function subscribeOscBinaryChannel(
  onFrame: (frame: DecodedOscBinaryFrame) => void,
): Promise<{
  readonly ack: OscSubscribeAck;
  readonly unsubscribe: () => Promise<void>;
}> {
  const channel = new TauriBinaryChannel<ArrayBuffer>((raw) => {
    const buffer: ArrayBuffer | null = raw instanceof ArrayBuffer
      ? raw
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(
          (raw as ArrayBufferView).buffer,
          (raw as ArrayBufferView).byteOffset,
          (raw as ArrayBufferView).byteLength,
        ).slice().buffer
        : null;
    if (!buffer || buffer.byteLength === 0) return;
    onFrame(decodeOscBinaryFrame(buffer));
  });

  let ack: OscSubscribeAck;
  try {
    ack = await tauriInvoke<OscSubscribeAck>('fs01_osc_subscribe', {
      onFrame: channel,
    });
  } catch (err) {
    channel.close();
    throw err;
  }

  let unsubscribed = false;
  const unsubscribe = async () => {
    if (unsubscribed) return;
    unsubscribed = true;
    channel.close();
    await tauriInvoke<boolean>('fs01_osc_unsubscribe', {
      subscriberId: ack.subscriberId,
    }).catch(() => false);
  };

  return { ack, unsubscribe };
}
