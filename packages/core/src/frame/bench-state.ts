// Flags set by the benchmark hooks; read only behind `__BENCH__` (benchmark plan §4.6).
export const benchState = {
  /** Emit performance.mark/measure per frame (profiling runs only: they allocate). */
  marks: false,
  /** Read the clock for stage timings; off in allocation runs (clock reads box a heap number). */
  clock: true,
};
