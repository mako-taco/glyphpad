// Dev-only switches and error types (MEM-6). In the production bundle every error class below is
// replaced by plain `Error` (the class bodies are dead code), and nothing here is ever thrown.

/** Dev-build options. Checks can be switched off for profiling a dev build (plan §21). */
export const devOptions = {
  /** Proxy and copy-compare borrow checks (MEM-6). */
  borrowChecks: true,
  /** Sample one acquire stack per N pool acquisitions for leak reports. */
  poolStackSampleRate: 16,
};

type ErrorClass = new (message: string) => Error;

/** Using a borrowed value after its callback returned, or reading a released pool handle. */
export const StaleBorrowError: ErrorClass = __DEV__
  ? class StaleBorrowError extends Error {
      override name = 'StaleBorrowError';
    }
  : Error;

/** A plugin wrote to a borrowed, read-only value. */
export const BorrowMutationError: ErrorClass = __DEV__
  ? class BorrowMutationError extends Error {
      override name = 'BorrowMutationError';
    }
  : Error;

/** A pool handle was still outstanding for an owner that was destroyed. */
export const PoolLeakError: ErrorClass = __DEV__
  ? class PoolLeakError extends Error {
      override name = 'PoolLeakError';
    }
  : Error;

/** A pool handle or buffer was released twice, or a stale handle was used. */
export const PoolHandleError: ErrorClass = __DEV__
  ? class PoolHandleError extends Error {
      override name = 'PoolHandleError';
    }
  : Error;
