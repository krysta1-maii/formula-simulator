import {
  ProtocolException,
  decodeEpisodeBundle,
  decodeReplayContainerBytes,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeSolveRequest,
  validatePhysicsInput,
  validateSelfTestReport,
  type EpisodeBundleV2,
  type EpisodeDecodeReplayRequest,
  type EpisodeSolveRequest,
  type PhysicsInputV1,
  type SelfTestReport,
  type StepHz,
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

export async function runSelfTestsTauri(
  input: PhysicsInputV1,
  stepHz: StepHz = 500,
  seed = 0,
): Promise<SelfTestReport> {
  const validated = validatePhysicsInput(input);
  const started = performance.now();
  const rawJson = await tauriInvoke<string>('fs01_run_self_tests', {
    requestJson: JSON.stringify({
      input: validated,
      stepHz,
      seed,
    }),
  });
  let parsed: SelfTestReport;
  try {
    parsed = JSON.parse(rawJson) as SelfTestReport;
  } catch {
    throw new ProtocolException('E_INTERNAL', 'Malformed JSON from fs01_run_self_tests');
  }
  return validateSelfTestReport({
    ...parsed,
    durationMs: Math.max(0, performance.now() - started),
  });
}
