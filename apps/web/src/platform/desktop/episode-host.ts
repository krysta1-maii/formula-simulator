import {
  ProtocolException,
  decodeEpisodeBundle,
  validateEpisodeSolveRequest,
  type EpisodeBundleV1,
  type EpisodeSolveRequest,
} from '@fs01/protocol';
import { tauriInvoke } from './tauri-ipc';

export async function solveEpisodeBundleTauri(
  request: EpisodeSolveRequest,
): Promise<EpisodeBundleV1> {
  const validated = validateEpisodeSolveRequest(request);
  const raw = await tauriInvoke<ArrayBuffer | Uint8Array | number[]>(
    'fs01_solve_episode_bundle',
    { requestJson: JSON.stringify(validated) },
  );
  if (raw instanceof ArrayBuffer) {
    return decodeEpisodeBundle(raw);
  }
  if (raw instanceof Uint8Array) {
    const aligned = raw.byteOffset % 8 === 0 ? raw : raw.slice();
    return decodeEpisodeBundle(aligned);
  }
  if (Array.isArray(raw)) {
    return decodeEpisodeBundle(new Uint8Array(raw).buffer);
  }
  throw new ProtocolException(
    'E_BAD_MESSAGE',
    'Unexpected Tauri fs01_solve_episode_bundle binary response type',
  );
}
