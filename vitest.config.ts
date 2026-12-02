import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PROTOCOL_DIR = resolve(ROOT, 'packages/protocol');
const isProtocolPackageCwd = resolve(process.cwd()) === PROTOCOL_DIR;

export default defineConfig({
  root: ROOT,
  test: isProtocolPackageCwd
    ? {
        include: ['packages/protocol/test/**/*.test.ts'],
        watch: false,
      }
    : {
        watch: false,
        projects: [
          {
            root: PROTOCOL_DIR,
            test: {
              name: 'protocol',
              include: ['test/**/*.test.ts'],
            },
          },
          'packages/oscilloscope/vitest.config.ts',
          'packages/renderer/vitest.config.ts',
          'apps/web/vitest.config.ts',
        ],
      },
});
