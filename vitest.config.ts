import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Tests run against the core sources, so no build step is needed first.
    alias: {
      '@flagdock/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@flagdock/web': fileURLToPath(new URL('./packages/web-sdk/src/index.ts', import.meta.url)),
      '@flagdock/cli/clean': fileURLToPath(new URL('./packages/cli/src/clean.ts', import.meta.url)),
    },
  },
  test: { include: ['packages/*/test/**/*.test.ts'], testTimeout: 20_000 },
});
