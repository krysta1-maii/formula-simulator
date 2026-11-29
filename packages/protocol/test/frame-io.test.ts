import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_LAYOUT, FRAME_EXTENSION_LAYOUT, copyFramePair, createCoreFrameView,
  createFrameExtensionView, readFrameArray, readFrameHeader, readFrameScalar,
  writeCoreFrameField, writeExtensionFrameField, writeFrameHeader,
} from '../src';

describe('144/30 frame readers and writers', () => {
  it('reads and writes scalar and corner-major array fields at frozen offsets', () => {
    const coreBuffer = new ArrayBuffer(1152);
    const extensionBuffer = new ArrayBuffer(240);
    const core = createCoreFrameView(coreBuffer);
    const extension = createFrameExtensionView(extensionBuffer);
    writeFrameHeader(core, {
      frameSeq: 9, simTime: 0.09, revisions: { geometryRevision: 2, setupRevision: 3 }, solverFlags: 1,
    });
    writeCoreFrameField(core, 'aero_drag_n', 123.5);
    writeCoreFrameField(core, 'wheel_pos', Float64Array.from({ length: 12 }, (_, index) => index + 0.5));
    writeExtensionFrameField(extension, 'cg_world', [1, 2, 3]);
    writeExtensionFrameField(extension, 'aero_flap_rad', [0.1, 0.2]);
    expect(readFrameScalar(CORE_FRAME_LAYOUT, core, 'aero_drag_n')).toBe(123.5);
    expect([...readFrameArray(CORE_FRAME_LAYOUT, core, 'wheel_pos')]).toEqual(
      Array.from({ length: 12 }, (_, index) => index + 0.5));
    expect([...readFrameArray(FRAME_EXTENSION_LAYOUT, extension, 'cg_world')]).toEqual([1, 2, 3]);
    expect(readFrameHeader(core)).toEqual({
      frameSeq: 9, simTime: 0.09, revisions: { geometryRevision: 2, setupRevision: 3 }, solverFlags: 1,
    });
    const coreCopy = new Float64Array(144);
    const extensionCopy = new Float64Array(30);
    copyFramePair(core, extension, coreCopy, extensionCopy);
    expect(coreCopy).toEqual(core);
    expect(extensionCopy).toEqual(extension);
  });

  it('rejects invalid capacities and non-finite writes', () => {
    const core = new Float64Array(144);
    expect(() => writeCoreFrameField(core, 'body_pos', [1, 2])).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => writeCoreFrameField(core, 'sim_time', Number.NaN)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => readFrameScalar(CORE_FRAME_LAYOUT, new Float64Array(143), 'sim_time')).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });
});
