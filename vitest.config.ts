import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

export const alias = {
  '@wirehop/protocol': src('./packages/protocol/src/index.ts'),
  '@wirehop/core': src('./packages/core/src/index.ts'),
  '@wirehop/web-core': src('./packages/web-core/src/index.ts'),
};

export default defineConfig({
  resolve: { alias },
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.ts',
      'apps/*/build/**/*.test.ts',
    ],
    testTimeout: 10_000,
  },
});
