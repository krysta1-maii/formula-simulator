import { CORE_FRAME_BYTE_LENGTH, CORE_FRAME_LAYOUT, CORE_FRAME_WORD_COUNT,
  F64_BYTES, FRAME_EXTENSION_BYTE_LENGTH, FRAME_EXTENSION_LAYOUT,
  FRAME_EXTENSION_WORD_COUNT, type FrameLayout } from './frame-layout';
import type { RevisionToken } from './backend';
import { ProtocolException } from './errors';
import { hasOwnSafeKey } from './prototype-guard';

export const SOLVER_FLAGS_MAX = 0x7ff as const;
export const MAX_TIRE_STATUS_CODE = 4 as const;

export function isValidSolverFlags(flags: number): boolean {
  if (!Number.isSafeInteger(flags) || flags < 0 || flags > SOLVER_FLAGS_MAX) return false;
  if ((flags & 0b11) === 3) return false;
  if (((flags >>> 7) & 0b11) === 3) return false;
  return true;
}

export function isValidTireStatusCode(code: number): boolean {
  return Number.isSafeInteger(code) && code >= 0 && code <= MAX_TIRE_STATUS_CODE;
}

export interface FrameHeader {
  frameSeq: number;
  simTime: number;
  revisions: RevisionToken;
  solverFlags: number;
}

function assertWords(layout: FrameLayout, words: Float64Array): void {
  if (words.length !== layout.wordCount) {
    throw new ProtocolException('E_BAD_MESSAGE',
      `Frame ${layout.wordCount} words required, received ${words.length}`);
  }
}

function field(layout: FrameLayout, name: string) {
  if (!hasOwnSafeKey(layout.fields, name)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Unknown frame field: ${name}`);
  }
  const entry = layout.fields[name];
  if (!entry) throw new ProtocolException('E_BAD_MESSAGE', `Unknown frame field: ${name}`);
  return entry;
}

export function createCoreFrameView(buffer: ArrayBufferLike, byteOffset = 0): Float64Array {
  if (byteOffset % F64_BYTES !== 0 || byteOffset < 0
      || byteOffset + CORE_FRAME_BYTE_LENGTH > buffer.byteLength) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid core frame view offset or byte length');
  }
  return new Float64Array(buffer, byteOffset, CORE_FRAME_WORD_COUNT);
}

export function createFrameExtensionView(buffer: ArrayBufferLike, byteOffset = 0): Float64Array {
  if (byteOffset % F64_BYTES !== 0 || byteOffset < 0
      || byteOffset + FRAME_EXTENSION_BYTE_LENGTH > buffer.byteLength) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid extension frame view offset or byte length');
  }
  return new Float64Array(buffer, byteOffset, FRAME_EXTENSION_WORD_COUNT);
}

export function writeFrameScalar(
  layout: FrameLayout, words: Float64Array, name: string, value: number,
): void {
  assertWords(layout, words);
  const entry = field(layout, name);
  const finiteOrAllowedNaN = Number.isFinite(value)
    || (entry.allowDegradedNaN && Number.isNaN(value));
  if (entry.length !== 1 || !finiteOrAllowedNaN) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid scalar write for ${name}`);
  }
  words[entry.index] = value;
}

export function readFrameScalar(layout: FrameLayout, words: Float64Array, name: string): number {
  assertWords(layout, words);
  const entry = field(layout, name);
  if (entry.length !== 1) throw new ProtocolException('E_BAD_MESSAGE', `${name} is not scalar`);
  return words[entry.index] ?? Number.NaN;
}

export function writeFrameArray(
  layout: FrameLayout, words: Float64Array, name: string, values: ArrayLike<number>,
): void {
  assertWords(layout, words);
  const entry = field(layout, name);
  if (values.length !== entry.length) {
    throw new ProtocolException('E_BAD_MESSAGE',
      `Field ${name} requires ${entry.length} values, received ${values.length}`);
  }
  const allowNaN = entry.allowDegradedNaN;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (typeof value !== 'number'
        || (!Number.isFinite(value) && !(allowNaN && Number.isNaN(value)))) {
      throw new ProtocolException('E_BAD_MESSAGE', `Non-finite value in ${name}[${index}]`);
    }
  }
  words.set(values, entry.index);
}

export function readFrameArray(
  layout: FrameLayout, words: Float64Array, name: string, output?: Float64Array,
): Float64Array {
  assertWords(layout, words);
  const entry = field(layout, name);
  const target = output ?? new Float64Array(entry.length);
  if (target.length !== entry.length) {
    throw new ProtocolException('E_BAD_MESSAGE',
      `Output for ${name} requires ${entry.length} values`);
  }
  target.set(words.subarray(entry.index, entry.index + entry.length));
  return target;
}

export function writeCoreFrameField(
  words: Float64Array, name: keyof typeof CORE_FRAME_LAYOUT.fields,
  value: number | ArrayLike<number>,
): void {
  if (typeof value === 'number') writeFrameScalar(CORE_FRAME_LAYOUT, words, name, value);
  else writeFrameArray(CORE_FRAME_LAYOUT, words, name, value);
}

export function writeExtensionFrameField(
  words: Float64Array, name: keyof typeof FRAME_EXTENSION_LAYOUT.fields,
  value: number | ArrayLike<number>,
): void {
  if (typeof value === 'number') writeFrameScalar(FRAME_EXTENSION_LAYOUT, words, name, value);
  else writeFrameArray(FRAME_EXTENSION_LAYOUT, words, name, value);
}

export function readFrameHeader(core: Float64Array): FrameHeader {
  assertWords(CORE_FRAME_LAYOUT, core);
  const frameSeq = core[0] ?? Number.NaN;
  const simTime = core[1] ?? Number.NaN;
  const geometryRevision = core[2] ?? Number.NaN;
  const setupRevision = core[3] ?? Number.NaN;
  const solverFlags = core[4] ?? Number.NaN;
  if (!Number.isSafeInteger(frameSeq) || frameSeq < 1
      || !Number.isFinite(simTime) || simTime < 0
      || !Number.isSafeInteger(geometryRevision) || geometryRevision < 0
      || !Number.isSafeInteger(setupRevision) || setupRevision < 0
      || !isValidSolverFlags(solverFlags)) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid frame header', {
      details: { frameSeq, simTime, geometryRevision, setupRevision, solverFlags },
    });
  }
  return {
    frameSeq, simTime, solverFlags,
    revisions: { geometryRevision, setupRevision },
  };
}

export function writeFrameHeader(core: Float64Array, header: FrameHeader): void {
  assertWords(CORE_FRAME_LAYOUT, core);
  if (!Number.isSafeInteger(header.frameSeq) || header.frameSeq < 1
      || !Number.isFinite(header.simTime) || header.simTime < 0
      || !Number.isSafeInteger(header.revisions.geometryRevision) || header.revisions.geometryRevision < 0
      || !Number.isSafeInteger(header.revisions.setupRevision) || header.revisions.setupRevision < 0
      || !isValidSolverFlags(header.solverFlags)) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid frame header');
  }
  core[0] = header.frameSeq;
  core[1] = header.simTime;
  core[2] = header.revisions.geometryRevision;
  core[3] = header.revisions.setupRevision;
  core[4] = header.solverFlags;
}

export function copyFramePair(
  coreSource: Float64Array, extensionSource: Float64Array,
  coreTarget: Float64Array, extensionTarget: Float64Array,
): void {
  assertWords(CORE_FRAME_LAYOUT, coreSource);
  assertWords(FRAME_EXTENSION_LAYOUT, extensionSource);
  assertWords(CORE_FRAME_LAYOUT, coreTarget);
  assertWords(FRAME_EXTENSION_LAYOUT, extensionTarget);
  coreTarget.set(coreSource);
  extensionTarget.set(extensionSource);
}
