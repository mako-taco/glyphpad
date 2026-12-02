/**
 * Replaced at build time: `true` in the development bundle and in dev test runs, `false` in the
 * production bundle, where every `if (__DEV__)` block is dead-code-eliminated (MEM-6).
 */
declare const __DEV__: boolean;

/**
 * Replaced at build time: `true` in the benchmark bundle (`dist/index.bench.js`) and in tests, where
 * the benchmark hooks (test clock, input injection, GL spy, marks) exist; `false` in the production
 * and development bundles, where they are dead-code-eliminated (benchmark plan §4.6).
 */
declare const __BENCH__: boolean;
