import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtocolException } from '@fs01/protocol';
import {
  SWEEP_FINAL_FRAME_VERSION,
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
  decodeSweepCellBatchFrame,
  decodeSweepFinalResultFrame,
  finishDesktopSmoke,
  startDesktopSmokeDriverIfConfigured,
  tauriInvoke,
  tauriInvokeRaw,
  type WorkbenchSmokeHost,
} from '../src/platform/desktop';
import { getRuntimeDesktopHostBridge } from '../src/runtime/desktop-host-bridge';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(WEB_DIR, '../..');

describe('DH-P1-04, HOST-01, DH-P2-09, DH-P2-10, CI-P2-03: Desktop security & bounds hardening', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('honors timeoutMs in tauriInvoke, tauriInvokeRaw, and RuntimeDesktopHostBridge without forwarding timeoutMs to internals', async () => {
    vi.useFakeTimers();
    const invokeSpy = vi.fn(() => new Promise(() => undefined));
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: invokeSpy,
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
      },
      location: { protocol: 'tauri:', hostname: 'localhost' },
    };

    const p1 = tauriInvoke('fs01_run_preset_comparison', { requestJson: '{}' }, { timeoutMs: 120 });
    const p1Expect = expect(p1).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('timed out after 120ms'),
    });
    await vi.advanceTimersByTimeAsync(121);
    await p1Expect;
    expect(invokeSpy).toHaveBeenCalledWith('fs01_run_preset_comparison', { requestJson: '{}' }, undefined);

    const p2 = tauriInvokeRaw('fs01_save_binary_file', new Uint8Array([1, 2, 3]), { 'x-fs01-format': 'csv' }, 75);
    const p2Expect = expect(p2).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('timed out after 75ms'),
    });
    await vi.advanceTimersByTimeAsync(76);
    await p2Expect;

    const bridge = getRuntimeDesktopHostBridge();
    expect(bridge).not.toBeNull();
    const p3 = bridge!.invoke('fs01_run_preset_comparison', { requestJson: '{}' }, { timeoutMs: 50 });
    const p3Expect = expect(p3).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('timed out after 50ms'),
    });
    await vi.advanceTimersByTimeAsync(51);
    await p3Expect;
  });

  it('rejects nx * ny overflow, truncated frames, and malformed metadata before allocation in native sweep decoder', () => {
    const overflowBuf = new ArrayBuffer(64);
    const ov = new DataView(overflowBuf);
    ov.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    ov.setUint8(1, 0);
    ov.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
    ov.setUint32(4, 0x4000_0000, true);
    ov.setUint32(8, 0x4000_0000, true);
    ov.setUint32(12, 1, true);
    ov.setUint32(16, 0, true);
    ov.setUint32(20, 500, true);
    ov.setUint32(24, 2, true);
    new Uint8Array(overflowBuf, 32, 2).set(new TextEncoder().encode('{}'));
    expect(() => decodeSweepFinalResultFrame(overflowBuf)).toThrow(ProtocolException);

    const hugeAllocBuf = new ArrayBuffer(64);
    const hv = new DataView(hugeAllocBuf);
    hv.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    hv.setUint8(1, 0);
    hv.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
    hv.setUint32(4, 65536, true);
    hv.setUint32(8, 65536, true);
    hv.setUint32(12, 4, true);
    hv.setUint32(16, 0, true);
    hv.setUint32(20, 500, true);
    hv.setUint32(24, 2, true);
    new Uint8Array(hugeAllocBuf, 32, 2).set(new TextEncoder().encode('{}'));
    expect(() => decodeSweepFinalResultFrame(hugeAllocBuf)).toThrow(/Truncated|overflow/i);

    const badStatusBuf = new ArrayBuffer(64);
    const sv = new DataView(badStatusBuf);
    sv.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    sv.setUint8(1, 9);
    sv.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
    expect(() => decodeSweepFinalResultFrame(badStatusBuf)).toThrow(/status byte/i);

    const badBatchBuf = new ArrayBuffer(24);
    const bv = new DataView(badBatchBuf);
    bv.setUint8(0, SWEEP_FRAME_CELL_BATCH);
    bv.setUint16(2, 1, true);
    bv.setUint32(4, 1, true);
    bv.setUint32(8, 1, true);
    bv.setUint32(12, 1024, true);
    expect(() => decodeSweepCellBatchFrame(badBatchBuf)).toThrow(ProtocolException);
  });

  it('disables desktop smoke driver and finishDesktopSmoke unless VITE_FS01_DESKTOP_SMOKE === "1"', async () => {
    const invokeSpy = vi.fn();
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: invokeSpy,
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
      },
      location: { protocol: 'tauri:', hostname: 'localhost' },
    };

    const dummyHost = {} as WorkbenchSmokeHost;
    startDesktopSmokeDriverIfConfigured(dummyHost);
    await finishDesktopSmoke({ ok: true }, 0);
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('locks Decision 6, HOST-01, and CI-P2-03 static configuration invariants across desktop & CI files', () => {
    const cargoToml = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8');
    expect(cargoToml).toMatch(/^\s*desktop-smoke\s*=\s*\[\s*\]/m);
    const defaultLine = cargoToml.match(/^\s*default\s*=\s*\[[^\]]*\]/m)?.[0] ?? '';
    expect(defaultLine).not.toContain('desktop-smoke');

    const buildRs = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/build.rs'), 'utf8');
    expect(buildRs).toContain('AppManifest::new()');
    expect(buildRs).toContain('.commands(APP_COMMANDS)');
    expect(buildRs).toContain('#[cfg(not(feature = "desktop-smoke"))]');
    expect(buildRs).toContain('#[cfg(feature = "desktop-smoke")]');

    const capJson = JSON.parse(
      readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/capabilities/default.json'), 'utf8'),
    ) as { permissions: string[] };
    expect(capJson.permissions).toContain('default');

    const libRs = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    expect(libRs).toMatch(/#\[cfg\(feature = "desktop-smoke"\)\]\s*#\[tauri::command\]\s*fn fs01_finish_smoke/);
    expect(libRs).toContain('sweep_for_page_load.reset_session();');
    expect(libRs).toContain('episode_for_page_load.reset_session();');
    expect(libRs).toContain('preset_compare_for_page_load.reset_session();');

    const fileIoRs = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/src/file_io.rs'), 'utf8');
    expect(fileIoRs).not.toContain('std::env::temp_dir');
    expect(fileIoRs).toContain('symlink_metadata');
    expect(fileIoRs).toContain('sync_parent_dir');

    const ciYml = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ciYml).toContain('pnpm --dir packages/asset-pipeline test');
    expect(ciYml).toContain('--features desktop-smoke');
  });
});
