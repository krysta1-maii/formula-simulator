import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeasibilityReportV1 } from '@fs01/protocol';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(HERE, '..');

function makeMockEpisodeHost(): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    solve: vi.fn(),
    cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
    decodeReplay: vi.fn(),
  };
}

function makeFeasibleReport(): FeasibilityReportV1 {
  return {
    feasible: true,
    violations: [],
    slices: [],
  };
}

describe('PR-2 compile-time harness gating', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDev = import.meta.env.DEV;
  const originalHarness = import.meta.env.VITE_FS01_HARNESS;
  const originalSmoke = import.meta.env.VITE_FS01_DESKTOP_SMOKE;

  const setImportMetaEnv = (env: {
    readonly DEV: boolean;
    readonly VITE_FS01_HARNESS?: string | undefined;
    readonly VITE_FS01_DESKTOP_SMOKE?: string | undefined;
  }): void => {
    const metaEnv = import.meta.env as Record<string, unknown>;
    metaEnv.DEV = env.DEV;
    if (env.VITE_FS01_HARNESS === undefined) {
      delete metaEnv.VITE_FS01_HARNESS;
    } else {
      metaEnv.VITE_FS01_HARNESS = env.VITE_FS01_HARNESS;
    }
    if (env.VITE_FS01_DESKTOP_SMOKE === undefined) {
      delete metaEnv.VITE_FS01_DESKTOP_SMOKE;
    } else {
      metaEnv.VITE_FS01_DESKTOP_SMOKE = env.VITE_FS01_DESKTOP_SMOKE;
    }
  };

  afterEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    setImportMetaEnv({
      DEV: originalDev,
      VITE_FS01_HARNESS: originalHarness,
      VITE_FS01_DESKTOP_SMOKE: originalSmoke,
    });
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    delete (globalThis as Record<string, unknown>).__FS01_DEV_SWEEP_ENDPOINT__;
  });

  it('locks HARNESS_ENABLED compile-time gates across main.tsx, workstation, debug bridges, native-sweep, and vite-env.d.ts', () => {
    const gatePattern =
      /const\s+HARNESS_ENABLED\s*=\s*import\.meta\.env\.DEV\s*\|\|\s*import\.meta\.env\.VITE_FS01_HARNESS\s*===\s*'1'\s*\|\|\s*import\.meta\.env\.VITE_FS01_DESKTOP_SMOKE\s*===\s*'1'\s*;/;

    for (const rel of [
      'src/main.tsx',
      'src/app/composition/workstation.ts',
      'src/app/composition/workstation-debug-bridges.ts',
      'src/platform/desktop/native-sweep.ts',
    ]) {
      const content = readFileSync(join(WEB_DIR, rel), 'utf8');
      expect(content).toMatch(gatePattern);
    }

    const mainTsx = readFileSync(join(WEB_DIR, 'src/main.tsx'), 'utf8');
    expect(mainTsx).toContain('attachGlobals: HARNESS_ENABLED');
    expect(mainTsx).not.toMatch(/attachGlobals:\s*true/);

    const viteEnv = readFileSync(join(WEB_DIR, 'src/vite-env.d.ts'), 'utf8');
    expect(viteEnv).toContain('VITE_FS01_HARNESS');
    expect(viteEnv).toContain('VITE_FS01_DESKTOP_SMOKE');
  });

  it('disables debug globals and HTTP dev sweep bridge when DEV is false and no harness env flag is set', async () => {
    vi.resetModules();
    setImportMetaEnv({
      DEV: false,
      VITE_FS01_HARNESS: undefined,
      VITE_FS01_DESKTOP_SMOKE: undefined,
    });

    const fakeWindow: Record<string, unknown> = {
      location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173', search: '' },
      __FS01_DEV_SWEEP_ENDPOINT__: '/__fs01_dev_sweep',
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: vi.fn(),
    };
    (globalThis as { window?: unknown }).window = fakeWindow;

    const { ProtocolException } = await import('@fs01/protocol');
    const nativeSweep = await import('../src/platform/desktop/native-sweep');
    const workstation = await import('../src/app/composition/workstation');

    expect(nativeSweep.getDevSweepEndpoint()).toBeNull();
    expect(nativeSweep.hasDevSweepEndpoint()).toBe(false);
    let validateErr: unknown = null;
    try {
      nativeSweep.validateDevSweepEndpoint('/__fs01_dev_sweep');
    } catch (err) {
      validateErr = err;
    }
    expect(validateErr).toBeInstanceOf(ProtocolException);
    expect((validateErr as { code?: unknown }).code).toBe('E_UNSUPPORTED');

    let factoryErr: unknown = null;
    try {
      nativeSweep.createHttpDevNativeSweepRunnerFactory('/__fs01_dev_sweep');
    } catch (err) {
      factoryErr = err;
    }
    expect(factoryErr).toBeInstanceOf(ProtocolException);
    expect((factoryErr as { code?: unknown }).code).toBe('E_UNSUPPORTED');

    const store = workstation.createWorkstationStore({
      autoStart: false,
      attachGlobals: true,
      storage: null,
      episodeSolver: makeMockEpisodeHost(),
      evaluateFeasibility: makeFeasibleReport,
    });
    store.markShellMounted();

    expect(store.capabilities().nativeSweep).toBe(false);
    expect(store.sweep.hasNativeSweep).toBe(false);
    expect(fakeWindow.__FS01_WORKSTATION__).toBeUndefined();
    expect(fakeWindow.__FS01_OSC__).toBeUndefined();
    expect(fakeWindow.__FS01_SWEEP__).toBeUndefined();
    expect(fakeWindow.__FS01_BOOT__).toBeUndefined();
    expect(fakeWindow.dispatchEvent).not.toHaveBeenCalled();

    await store.dispose();
  });

  it('re-enables debug globals and HTTP dev sweep bridge when VITE_FS01_HARNESS === "1" in non-DEV builds', async () => {
    vi.resetModules();
    setImportMetaEnv({
      DEV: false,
      VITE_FS01_HARNESS: '1',
      VITE_FS01_DESKTOP_SMOKE: undefined,
    });

    const fakeWindow: Record<string, unknown> = {
      location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173', search: '' },
      __FS01_DEV_SWEEP_ENDPOINT__: '/__fs01_dev_sweep',
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: vi.fn(),
    };
    (globalThis as { window?: unknown }).window = fakeWindow;

    const nativeSweep = await import('../src/platform/desktop/native-sweep');
    const workstation = await import('../src/app/composition/workstation');

    expect(nativeSweep.getDevSweepEndpoint()).toBe('/__fs01_dev_sweep');
    expect(nativeSweep.hasDevSweepEndpoint()).toBe(true);
    const runner = nativeSweep.createHttpDevNativeSweepRunnerFactory('/__fs01_dev_sweep')();
    expect(runner.isDisposed).toBe(false);
    await runner.dispose();

    const silentStore = workstation.createWorkstationStore({
      autoStart: false,
      attachGlobals: false,
      storage: null,
      episodeSolver: makeMockEpisodeHost(),
      evaluateFeasibility: makeFeasibleReport,
    });
    expect(fakeWindow.__FS01_WORKSTATION__).toBeUndefined();
    expect(fakeWindow.__FS01_BOOT__).toBeUndefined();
    await silentStore.dispose();

    const store = workstation.createWorkstationStore({
      autoStart: false,
      attachGlobals: true,
      storage: null,
      episodeSolver: makeMockEpisodeHost(),
      evaluateFeasibility: makeFeasibleReport,
    });
    store.markShellMounted();

    expect(store.capabilities().nativeSweep).toBe(true);
    expect(store.sweep.hasNativeSweep).toBe(true);
    expect(fakeWindow.__FS01_WORKSTATION__).toBeDefined();
    expect(fakeWindow.__FS01_OSC__).toBeDefined();
    expect(fakeWindow.__FS01_SWEEP__).toBeDefined();
    expect(fakeWindow.__FS01_BOOT__).toBeDefined();

    await store.dispose();
    expect(fakeWindow.__FS01_WORKSTATION__).toBeUndefined();
    expect(fakeWindow.__FS01_OSC__).toBeUndefined();
    expect(fakeWindow.__FS01_SWEEP__).toBeUndefined();
  });

  it('re-enables debug globals when VITE_FS01_DESKTOP_SMOKE === "1" in non-DEV builds', async () => {
    vi.resetModules();
    setImportMetaEnv({
      DEV: false,
      VITE_FS01_HARNESS: undefined,
      VITE_FS01_DESKTOP_SMOKE: '1',
    });

    const fakeWindow: Record<string, unknown> = {
      location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173', search: '' },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: vi.fn(),
    };
    (globalThis as { window?: unknown }).window = fakeWindow;

    const workstation = await import('../src/app/composition/workstation');
    const store = workstation.createWorkstationStore({
      autoStart: false,
      attachGlobals: true,
      storage: null,
      episodeSolver: makeMockEpisodeHost(),
      evaluateFeasibility: makeFeasibleReport,
    });

    expect(fakeWindow.__FS01_WORKSTATION__).toBeDefined();
    expect(fakeWindow.__FS01_OSC__).toBeDefined();
    expect(fakeWindow.__FS01_SWEEP__).toBeDefined();
    expect(fakeWindow.__FS01_BOOT__).toBeDefined();

    await store.dispose();
  });
});
