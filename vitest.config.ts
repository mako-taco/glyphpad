import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Core tests run twice: once with dev checks compiled in (__DEV__ = true) and once as production
// (__DEV__ = false), so production semantics never depend on dev-only code. Files named
// *.dev.test.ts exercise dev-only checks and run in the dev project only.
export default defineConfig({
  test: {
    // Property tests over large fixtures take several seconds on 2-core CI runners.
    testTimeout: 30_000,
    projects: [
      {
        define: { __DEV__: 'true', __BENCH__: 'true' },
        test: { name: 'core-dev', include: ['packages/core/test/**/*.test.ts'] },
      },
      {
        define: { __DEV__: 'false', __BENCH__: 'true' },
        test: {
          name: 'core-prod',
          include: ['packages/core/test/**/*.test.ts'],
          exclude: ['packages/core/test/**/*.dev.test.ts'],
        },
      },
      {
        define: { __DEV__: 'true', __BENCH__: 'false' },
        test: { name: 'keys', include: ['packages/keys/test/**/*.test.ts'] },
      },
      {
        define: { __DEV__: 'true', __BENCH__: 'true' },
        resolve: {
          alias: [
            { find: /^glyphpad\/gpu$/, replacement: fileURLToPath(new URL('./packages/core/src/gpu.ts', import.meta.url)) },
            { find: /^glyphpad\/gutter$/, replacement: fileURLToPath(new URL('./packages/core/src/gutter.ts', import.meta.url)) },
            { find: /^glyphpad$/, replacement: fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)) },
          ],
        },
        test: { name: 'motion-blur', include: ['packages/motion-blur/test/**/*.test.ts'] },
      },
      {
        define: { __DEV__: 'true', __BENCH__: 'false' },
        resolve: {
          alias: [
            { find: /^glyphpad\/tooltip$/, replacement: fileURLToPath(new URL('./packages/core/src/tooltip.ts', import.meta.url)) },
            { find: /^glyphpad$/, replacement: fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)) },
          ],
        },
        test: { name: 'lsp', include: ['packages/lsp/test/**/*.test.ts'] },
      },
      {
        test: { name: 'lint-rules', include: ['tools/**/test/**/*.test.js'] },
      },
      {
        define: { __DEV__: 'true', __BENCH__: 'false' },
        test: { name: 'demo', include: ['apps/demo/test/**/*.test.ts'] },
      },
    ],
  },
});
