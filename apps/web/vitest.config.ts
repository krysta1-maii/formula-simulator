import { availableParallelism, cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig, type TestProjectInlineConfiguration } from 'vitest/config';

const WEB_ROOT = fileURLToPath(new URL('.', import.meta.url));
const CPU_COUNT = Math.max(
  1,
  typeof availableParallelism === 'function' ? availableParallelism() : cpus().length,
);

export const LIGHT_MAX_WORKERS = Math.max(1, Math.min(8, CPU_COUNT - 1));
export const HEAVY_MAX_WORKERS = Math.max(1, Math.min(4, Math.floor(CPU_COUNT / 2)));

export const WEB_HEAVY_TEST_FILES = [
  'test/desktop-bridge.test.ts',
  'test/episode-runtime.test.ts',
  'test/episode-workstation-m4.test.ts',
  'test/machines.test.ts',
  'test/premapper-preview.test.ts',
  'test/r4-runtime-v53.test.ts',
  'test/stage2c-timebase-remediation.test.ts',
  'test/stage3-architecture-locks.test.ts',
  'test/v011-1-state-remediation.test.ts',
  'test/wasm-adapter-revisions.test.ts',
  'test/wasm-adapter.test.ts',
  'test/workbench-store.test.ts',
  'test/workstation-m4.test.ts',
  'test/wp3-replay-io-parquet.test.ts',
];

const WEB_RESOLVE_CONFIG = {
  resolve: {
    conditions: ['development', 'browser'],
  },
  ssr: {
    resolve: {
      conditions: ['development', 'browser'],
      externalConditions: ['development', 'browser'],
    },
  },
};

export const WEB_VITEST_PROJECTS: TestProjectInlineConfiguration[] = [
  {
    root: WEB_ROOT,
    ...WEB_RESOLVE_CONFIG,
    test: {
      name: 'web-unit',
      include: ['test/**/*.test.{ts,tsx}'],
      exclude: [...configDefaults.exclude, ...WEB_HEAVY_TEST_FILES],
      testTimeout: 15_000,
      hookTimeout: 15_000,
      sequence: {
        groupOrder: 0,
      },
    },
  },
  {
    root: WEB_ROOT,
    ...WEB_RESOLVE_CONFIG,
    test: {
      name: 'web-heavy',
      include: [...WEB_HEAVY_TEST_FILES],
      maxWorkers: HEAVY_MAX_WORKERS,
      testTimeout: 30_000,
      hookTimeout: 30_000,
      sequence: {
        groupOrder: 1,
      },
    },
  },
];

export default defineConfig({
  root: WEB_ROOT,
  ...WEB_RESOLVE_CONFIG,
  test: {
    watch: false,
    maxWorkers: LIGHT_MAX_WORKERS,
    projects: WEB_VITEST_PROJECTS,
  },
});
