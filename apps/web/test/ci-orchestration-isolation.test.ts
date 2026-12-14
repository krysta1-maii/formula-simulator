import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

type EnvMap = Readonly<Record<string, string | undefined>>;

type R4DistDirModule = {
  readonly resolveR4DistDir: (rootDir: string, env?: EnvMap) => string;
};

type R3ConcurrencyOptions = {
  readonly argv?: readonly string[];
  readonly env?: EnvMap;
  readonly requireHwGpu?: boolean;
  readonly fallbackOnly?: boolean;
};

type R3RendererModule = {
  readonly resolveR3SessionConcurrency: (options?: R3ConcurrencyOptions) => number;
};

async function importToolModule<T>(relPathFromTest: string): Promise<T> {
  const moduleUrl = new URL(relPathFromTest, import.meta.url).href;
  const loaded: unknown = await import(moduleUrl);
  return loaded as T;
}

describe('PR-2 CI orchestration isolation: resolveR4DistDir', () => {
  it('falls back to apps/web/dist when FS01_R4_DIST_DIR is unset or blank', async () => {
    const { resolveR4DistDir } = await importToolModule<R4DistDirModule>(
      '../../../tools/lib/r4-dist-dir.mjs',
    );
    expect(typeof resolveR4DistDir).toBe('function');

    const repoRoot = resolve('/workspace/formula-simulator');
    const expectedDefault = resolve(repoRoot, 'apps/web/dist');

    expect(resolveR4DistDir(repoRoot, {})).toBe(expectedDefault);
    expect(resolveR4DistDir(repoRoot, { FS01_R4_DIST_DIR: undefined })).toBe(expectedDefault);
    expect(resolveR4DistDir(repoRoot, { FS01_R4_DIST_DIR: '' })).toBe(expectedDefault);
    expect(resolveR4DistDir(repoRoot, { FS01_R4_DIST_DIR: '   \t\n  ' })).toBe(expectedDefault);
  });

  it('resolves relative and absolute isolated directories to normalized absolute paths', async () => {
    const { resolveR4DistDir } = await importToolModule<R4DistDirModule>(
      '../../../tools/lib/r4-dist-dir.mjs',
    );
    const repoRoot = resolve('/workspace/formula-simulator');

    expect(
      resolveR4DistDir(repoRoot, {
        FS01_R4_DIST_DIR: 'target/.tmp-review/web-dist-harness',
      }),
    ).toBe(resolve(repoRoot, 'target/.tmp-review/web-dist-harness'));

    expect(
      resolveR4DistDir(repoRoot, {
        FS01_R4_DIST_DIR: '  ./target/.tmp-review/scratch/../web-dist-harness  ',
      }),
    ).toBe(resolve(repoRoot, 'target/.tmp-review/web-dist-harness'));

    expect(
      resolveR4DistDir(repoRoot, {
        FS01_R4_DIST_DIR: 'apps/web/dist',
      }),
    ).toBe(resolve(repoRoot, 'apps/web/dist'));

    expect(
      resolveR4DistDir(repoRoot, {
        FS01_R4_DIST_DIR: '/tmp/fs01-r4-test',
      }),
    ).toBe(resolve('/tmp/fs01-r4-test'));
  });

  it('rejects filesystem root, repository root, ancestors, and protected source directories', async () => {
    const { resolveR4DistDir } = await importToolModule<R4DistDirModule>(
      '../../../tools/lib/r4-dist-dir.mjs',
    );
    const repoRoot = resolve('/workspace/formula-simulator');

    const dangerousTargets = [
      '/',
      '.',
      repoRoot,
      '..',
      'apps/desktop/src-tauri',
      'apps/desktop/src-tauri/permissions',
      'apps/web/src',
      'apps/web/src/domain',
      'apps/web/test',
      'packages',
      'packages/renderer',
      'crates',
      'crates/fs01-wasm',
      'tools',
      'tools/lib',
      'docs',
      'docs/plan',
      '.git',
      '.git/hooks',
      'node_modules',
      'target/../apps/desktop/src-tauri',
      resolve(repoRoot, 'apps/desktop/src-tauri/permissions'),
    ] as const;

    for (const candidate of dangerousTargets) {
      expect(
        () => resolveR4DistDir(repoRoot, { FS01_R4_DIST_DIR: candidate }),
        `expected "${candidate}" to be rejected`,
      ).toThrow();
    }
  });
});

describe('PR-2 CI orchestration isolation: resolveR3SessionConcurrency', () => {
  it('defaults to concurrency 2 in software rasterization mode and ignores explicit false/zero env values', async () => {
    const { resolveR3SessionConcurrency } = await importToolModule<R3RendererModule>(
      '../../../tools/verify-r3-renderer.mjs',
    );
    expect(typeof resolveR3SessionConcurrency).toBe('function');

    expect(resolveR3SessionConcurrency({ argv: [], env: {} })).toBe(2);
    expect(resolveR3SessionConcurrency({ argv: ['--require-chrome'], env: {} })).toBe(2);
    expect(
      resolveR3SessionConcurrency({
        argv: [],
        env: {},
        requireHwGpu: false,
        fallbackOnly: false,
      }),
    ).toBe(2);
    expect(
      resolveR3SessionConcurrency({
        argv: [],
        env: {
          FS_REQUIRE_HW_GPU: '0',
          FS_USE_HW_GPU: '0',
          FS01_R3_SERIAL: '0',
        },
      }),
    ).toBe(2);
    expect(
      resolveR3SessionConcurrency({
        argv: [],
        env: {
          FS_REQUIRE_HW_GPU: 'false',
          FS_USE_HW_GPU: 'false',
          FS01_R3_SERIAL: 'false',
        },
      }),
    ).toBe(2);
    expect(
      resolveR3SessionConcurrency({
        argv: [],
        env: {
          FS_REQUIRE_HW_GPU: 'FALSE',
          FS_USE_HW_GPU: 'False',
          FS01_R3_SERIAL: '',
        },
      }),
    ).toBe(2);
    expect(
      resolveR3SessionConcurrency({
        argv: [],
        env: {
          FS_REQUIRE_HW_GPU: undefined,
          FS_USE_HW_GPU: undefined,
          FS01_R3_SERIAL: undefined,
        },
      }),
    ).toBe(2);
  });

  it('returns concurrency 1 for hardware GPU, serial override, and fallback-only modes', async () => {
    const { resolveR3SessionConcurrency } = await importToolModule<R3RendererModule>(
      '../../../tools/verify-r3-renderer.mjs',
    );

    const serialCases: ReadonlyArray<{
      readonly label: string;
      readonly options: R3ConcurrencyOptions;
    }> = [
      { label: '--require-hw-gpu flag', options: { argv: ['--require-hw-gpu'], env: {} } },
      { label: 'requireHwGpu option', options: { argv: [], env: {}, requireHwGpu: true } },
      { label: 'FS_REQUIRE_HW_GPU=1', options: { argv: [], env: { FS_REQUIRE_HW_GPU: '1' } } },
      { label: 'FS_REQUIRE_HW_GPU=true', options: { argv: [], env: { FS_REQUIRE_HW_GPU: 'true' } } },
      { label: 'FS_REQUIRE_HW_GPU=TRUE', options: { argv: [], env: { FS_REQUIRE_HW_GPU: 'TRUE' } } },
      { label: '--hw-gpu flag', options: { argv: ['--hw-gpu'], env: {} } },
      { label: 'FS_USE_HW_GPU=1', options: { argv: [], env: { FS_USE_HW_GPU: '1' } } },
      { label: 'FS_USE_HW_GPU=true', options: { argv: [], env: { FS_USE_HW_GPU: 'true' } } },
      { label: 'FS_USE_HW_GPU=TRUE', options: { argv: [], env: { FS_USE_HW_GPU: 'TRUE' } } },
      { label: '--serial-sessions flag', options: { argv: ['--serial-sessions'], env: {} } },
      { label: 'FS01_R3_SERIAL=1', options: { argv: [], env: { FS01_R3_SERIAL: '1' } } },
      { label: 'FS01_R3_SERIAL=true', options: { argv: [], env: { FS01_R3_SERIAL: 'true' } } },
      { label: 'FS01_R3_SERIAL=TRUE', options: { argv: [], env: { FS01_R3_SERIAL: 'TRUE' } } },
      { label: '--fallback-only flag', options: { argv: ['--fallback-only'], env: {} } },
      { label: 'fallbackOnly option', options: { argv: [], env: {}, fallbackOnly: true } },
      {
        label: '--serial-sessions overrides false env',
        options: {
          argv: ['--require-chrome', '--serial-sessions'],
          env: { FS_REQUIRE_HW_GPU: '0', FS_USE_HW_GPU: 'false' },
        },
      },
      {
        label: 'FS01_R3_SERIAL=1 overrides false GPU env',
        options: {
          argv: ['--require-chrome'],
          env: { FS_REQUIRE_HW_GPU: '0', FS01_R3_SERIAL: '1' },
        },
      },
    ];

    for (const testCase of serialCases) {
      expect(resolveR3SessionConcurrency(testCase.options), testCase.label).toBe(1);
    }
  });
});

describe('PR-2 CI orchestration isolation: R4 verifier entrypoint guards', () => {
  it('dynamically imports all three R4 browser verifiers without launching Chrome', async () => {
    const verifierRelPaths = [
      '../../../tools/verify-r4-workbench.mjs',
      '../../../tools/verify-r4-oscilloscope.mjs',
      '../../../tools/verify-r4-sweep.mjs',
    ] as const;

    for (const relPath of verifierRelPaths) {
      const mod = await importToolModule<Record<string, unknown>>(relPath);
      expect(typeof mod, relPath).toBe('object');
      expect(mod, relPath).not.toBeNull();
    }
  });
});
