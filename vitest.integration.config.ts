import { defineConfig } from 'vitest/config';
import { alias } from './vitest.config.js';

// Integration tests spawn real daemon subprocesses from the built CLI
// (`pnpm test:integration` builds first). They only use loopback, ephemeral
// ports and temporary directories.
export default defineConfig({
  resolve: { alias },
  test: {
    include: ['tests/integration/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
