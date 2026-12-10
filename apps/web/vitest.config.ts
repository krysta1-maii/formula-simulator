import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    conditions: ['development', 'browser'],
  },
  ssr: {
    resolve: {
      conditions: ['development', 'browser'],
      externalConditions: ['development', 'browser'],
    },
  },
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    watch: false,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
