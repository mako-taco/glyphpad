// The per-frame clock. V8 returns performance.now() as a 16-byte heap number unless the caller is
// TurboFan-optimized with the fast API call, which frame code called from requestAnimationFrame
// doesn't reliably reach. Every per-frame clock read goes through `frameClock` so the
// zero-allocation test can turn them off (benchmark builds only) and assert zero bytes for the rest.

import { benchState } from './bench-state.js';

// With the clock off, reads still produce a double (not a small integer), so turning it off doesn't
// change the types optimized code was specialized for.
const stopped = new Float64Array(1);

/** @hot */
export function frameClock(): number {
  if (__BENCH__ && !benchState.clock) return stopped[0]!;
  return performance.now();
}
