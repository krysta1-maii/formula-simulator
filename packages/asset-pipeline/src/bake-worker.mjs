import { parentPort } from 'node:worker_threads';
import { encodeToKTX2 } from 'ktx2-encoder';
import { blurHalfRows, writeCaptureRows } from './environment-baker.mjs';

const envSessions = new Map();

if (parentPort) {
  parentPort.on('message', async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'init-env') {
      envSessions.set(message.envId, {
        target: new Float32Array(message.targetSab),
        pingPong: new Float32Array(message.pingPongSab)
      });
      if (message.id !== undefined) {
        parentPort.postMessage({ id: message.id, ok: true });
      }
      return;
    }
    if (message.type === 'release-env') {
      envSessions.delete(message.envId);
      if (message.id !== undefined) {
        parentPort.postMessage({ id: message.id, ok: true });
      }
      return;
    }
    const { id } = message;
    try {
      if (message.type === 'capture-rows') {
        const session = envSessions.get(message.envId);
        if (!session) throw new Error('Missing env session: ' + message.envId);
        writeCaptureRows(session.target, message.face, message.yStart, message.yEnd);
        parentPort.postMessage({ id, ok: true });
        return;
      }
      if (message.type === 'blur-half-rows') {
        const session = envSessions.get(message.envId);
        if (!session) throw new Error('Missing env session: ' + message.envId);
        const input = message.direction === 'targetToPingPong' ? session.target : session.pingPong;
        const output = message.direction === 'targetToPingPong' ? session.pingPong : session.target;
        blurHalfRows(
          input,
          output,
          message.lodIn,
          message.lodOut,
          message.sigma,
          message.latitudinal,
          message.poleAxis,
          message.yStart,
          message.yEnd
        );
        parentPort.postMessage({ id, ok: true });
        return;
      }
      if (message.type === 'encode-ktx2') {
        const { data, width, height, srgb, codec = 'UASTC', normal = false } = message;
        if (codec !== 'UASTC' && codec !== 'ETC1S') throw new Error('Unknown codec: ' + codec);
        const rgba = data instanceof Uint8Array ? data : new Uint8Array(data);
        if (rgba.byteLength !== width * height * 4) {
          throw new Error('encode-ktx2 requires a complete RGBA Uint8Array');
        }
        const isUASTC = codec === 'UASTC';
        const encoded = await encodeToKTX2(new Uint8Array(), {
          imageDecoder: async (source) => {
            if (source.byteLength !== 0) throw new Error('Raw encoder received a non-empty source placeholder');
            return { data: rgba, width, height };
          },
          isUASTC,
          needSupercompression: isUASTC,
          generateMipmap: true,
          isKTX2File: true,
          isYFlip: false,
          enableDebug: false,
          isSetKTX2SRGBTransferFunc: srgb,
          isPerceptual: srgb,
          isNormalMap: normal,
          isHDR: false,
          ...(isUASTC
            ? { uastcLDRQualityLevel: 2, enableRDO: true, rdoQualityLevel: 1.25 }
            : { qualityLevel: 160, compressionLevel: 2 })
        });
        const outputBytes =
          encoded.buffer instanceof ArrayBuffer
          && encoded.byteOffset === 0
          && encoded.byteLength === encoded.buffer.byteLength
            ? encoded
            : encoded.slice();
        parentPort.postMessage({ id, ok: true, bytes: outputBytes }, [outputBytes.buffer]);
        return;
      }
      throw new Error('Unknown bake-worker message type: ' + String(message.type));
    } catch (error) {
      parentPort.postMessage({
        id,
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined
        }
      });
    }
  });
}
