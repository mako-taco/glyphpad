// glyphpad/lang-lezer-worker: the parse worker of glyphpad/lang-lezer. A worker module imports
// its grammar and calls `serveLezer`:
//
//   // my-lezer.worker.ts
//   import { parser } from '@lezer/javascript';
//   import { serveLezer } from 'glyphpad/lang-lezer-worker';
//   serveLezer(parser);
//
// and the page passes `worker: () => new Worker(new URL('./my-lezer.worker.js', import.meta.url),
// { type: 'module' })` to `lezer()`. The worker parses in slices of SLICE_MS so edits get in.

import type { Parser } from '@lezer/common';
import { LezerSession } from './lezer/session.js';
import type { LezerFromWorker, LezerToWorker } from './lezer/protocol.js';

export type { LezerFromWorker, LezerToWorker } from './lezer/protocol.js';
export { LezerSession } from './lezer/session.js';

/** Parse work per slice before yielding to incoming edits, in ms. */
export const SLICE_MS = 8;

/** The worker's global scope, as `serveLezer` uses it. */
export interface WorkerScope {
  addEventListener(type: 'message', listener: (e: { data: LezerToWorker }) => void): void;
  postMessage(msg: LezerFromWorker, transfer: Transferable[]): void;
}

/** @cold Answers glyphpad/lang-lezer's messages in this worker with `parser`. */
export function serveLezer(parser: Parser, scope: WorkerScope = self as unknown as WorkerScope): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let at = Infinity;
  const run = (): void => {
    timer = null;
    at = Infinity;
    try {
      if (session.step(performance.now() + SLICE_MS)) wake(0);
    } catch (err) {
      scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) }, []);
    }
  };
  const wake = (delay: number): void => {
    const t = performance.now() + delay;
    if (timer !== null) {
      if (at <= t) return;
      clearTimeout(timer);
    }
    at = t;
    timer = setTimeout(run, delay);
  };
  const session = new LezerSession(
    parser,
    (msg, transfer) => scope.postMessage(msg, transfer),
    wake,
  );
  scope.addEventListener('message', (e) => {
    try {
      session.handle(e.data);
    } catch (err) {
      scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) }, []);
    }
  });
}
