import {
  ProtocolException,
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  decodeEpisodeBundle,
  decodeReplayContainer,
  decodeReplayContainerBytes,
  formatTelemetrySeriesCsv,
  readReplayHeaderMeta,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeSolveRequest,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  type EpisodeBundleV2,
  type EpisodeDecodeReplayRequest,
  type EpisodeExportReplayRequest,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type ReplayExportResult,
} from '@fs01/protocol';
import { getDesktopSessionToken, tauriInvoke, tauriInvokeRaw } from './tauri-ipc';

function decodeRawBinaryResponse(raw: unknown, cmd: string): ArrayBuffer {
  if (raw instanceof ArrayBuffer) {
    return raw;
  }
  if (raw instanceof Uint8Array) {
    return raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength && raw.buffer instanceof ArrayBuffer
      ? raw.buffer
      : raw.slice().buffer;
  }
  if (Array.isArray(raw)) {
    return new Uint8Array(raw as number[]).buffer;
  }
  throw new ProtocolException('E_BAD_MESSAGE', `Unexpected Tauri ${cmd} binary response type`);
}

export async function solveEpisodeBundleTauri(
  request: EpisodeSolveRequest,
): Promise<EpisodeBundleV2> {
  const validated = validateEpisodeSolveRequest(request);
  const raw = await tauriInvoke<ArrayBuffer | Uint8Array | number[]>(
    'fs01_solve_episode_bundle',
    {
      requestJson: JSON.stringify(validated),
      sessionToken: getDesktopSessionToken(),
    },
  );
  return decodeEpisodeBundle(decodeRawBinaryResponse(raw, 'fs01_solve_episode_bundle'));
}

export async function cancelEpisodeBundleTauri(episodeEpoch: number): Promise<boolean> {
  if (!Number.isSafeInteger(episodeEpoch) || episodeEpoch < 0) {
    throw new ProtocolException('E_BAD_MESSAGE', 'episodeEpoch must be a non-negative safe integer');
  }
  return tauriInvoke<boolean>('fs01_cancel_episode_bundle', {
    episodeEpoch,
    sessionToken: getDesktopSessionToken(),
  });
}

export async function evaluateFeasibilityTauri(
  request: FeasibilityEvalRequest,
): Promise<FeasibilityReportV1> {
  const validated = validateFeasibilityEvalRequest(request);
  const raw = await tauriInvoke<unknown>('fs01_evaluate_feasibility_and_slices', {
    requestJson: JSON.stringify(validated),
  });
  return validateFeasibilityReport(raw);
}

export async function exportEpisodeReplayTauri(
  request: EpisodeExportReplayRequest,
): Promise<ReplayExportResult> {
  const validated = validateEpisodeExportReplayRequest(request);
  const raw = await tauriInvoke<ArrayBuffer | Uint8Array | number[]>(
    'fs01_export_episode_replay',
    {
      requestJson: JSON.stringify({
        input: validated.input,
        stepHz: validated.stepHz,
        seed: validated.seed,
        format: 'fs01replay',
        compression: 'none',
        appVersion: validated.appVersion ?? '0.12.4',
        createdAt: validated.createdAt ?? new Date().toISOString(),
      }),
    },
  );
  const rawBuffer = decodeRawBinaryResponse(raw, 'fs01_export_episode_replay');
  const rawBytes = new Uint8Array(rawBuffer);
  assertReplayWithinUncompressedLimit(rawBytes);

  if (validated.format === 'csv') {
    const container = decodeReplayContainer(rawBuffer);
    const track = container.bundle.tracks[0]!;
    const data = formatTelemetrySeriesCsv(track.telemetryF64, track.sampleCount);
    return {
      format: 'csv',
      compression: 'none',
      mimeType: 'text/csv;charset=utf-8',
      suggestedFileName: 'fs01-replay.csv',
      byteLength: data.byteLength,
      sampleCount: track.sampleCount,
      inputHash: container.header.inputHash,
      data,
    };
  }

  const header = readReplayHeaderMeta(rawBytes);
  const data = validated.compression === 'gzip'
    ? await compressDeterministicGzip(rawBytes)
    : rawBuffer;
  return {
    format: 'fs01replay',
    compression: validated.compression,
    mimeType: 'application/octet-stream',
    suggestedFileName: 'fs01-replay.fs01replay',
    byteLength: data.byteLength,
    sampleCount: header.sampleCount,
    inputHash: header.inputHash,
    data,
  };
}

export async function decodeEpisodeReplayTauri(
  request: EpisodeDecodeReplayRequest,
): Promise<EpisodeBundleV2> {
  const validated = validateEpisodeDecodeReplayRequest(request);
  const rawBytes = await decodeReplayContainerBytes(validated.data);
  const headers: Record<string, string> = {
    'x-fs01-episode-epoch': String(validated.episodeEpoch),
    'x-fs01-session-token': getDesktopSessionToken(),
  };
  const label = validated.fileName?.trim();
  if (label) {
    headers['x-fs01-file-name'] = encodeURIComponent(label);
  }
  const raw = await tauriInvokeRaw<ArrayBuffer | Uint8Array | number[]>(
    'fs01_decode_episode_replay',
    rawBytes,
    headers,
  );
  return decodeEpisodeBundle(decodeRawBinaryResponse(raw, 'fs01_decode_episode_replay'));
}
