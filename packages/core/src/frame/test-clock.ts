import type { FrameHost } from './scheduler.js';

// Steppable clock for lockstep runs (benchmark plan §4.3, §4.6): replaces requestAnimationFrame and
// the idle callback, so frame boundaries are identical on every run. Only referenced from the
// benchmark hooks, so production bundles don't contain it.

export class TestClock implements FrameHost {
  time = 0;
  /** Frames run through `step`. */
  steps = 0;
  private _frame: ((time: number) => void) | null = null;
  private _idle: (() => void) | null = null;

  now(): number {
    return this.time;
  }

  requestFrame(cb: (time: number) => void): void {
    this._frame = cb;
  }

  requestIdle(cb: () => void): void {
    this._idle = cb;
  }

  inputPending(): boolean {
    return false;
  }

  /** Whether a frame is waiting for the next step. */
  get framePending(): boolean {
    return this._frame !== null;
  }

  /** Whether idle work is waiting. */
  get idlePending(): boolean {
    return this._idle !== null;
  }

  /**
   * @hot Advances time by `ms` and runs the pending frame, if any. With `idle`, also runs one idle
   * slice afterwards. Returns whether a frame ran.
   */
  step(ms = 1000 / 60, idle = false): boolean {
    this.time += ms;
    const f = this._frame;
    this._frame = null;
    if (f) {
      this.steps++;
      f(this.time);
    }
    if (idle) this.runIdleSlice();
    return f !== null;
  }

  /** @hot Runs one idle slice if idle work is pending. */
  runIdleSlice(): boolean {
    const i = this._idle;
    this._idle = null;
    if (i) i();
    return i !== null;
  }

  /** Runs idle slices until no idle work remains (at most `maxSlices`). Returns slices run. */
  flushIdle(maxSlices = 100_000): number {
    let n = 0;
    while (this._idle && n < maxSlices) {
      this.runIdleSlice();
      n++;
    }
    return n;
  }

  /** Steps frames until none is pending (at most `maxFrames`). Returns frames run. */
  settle(maxFrames = 1000, ms = 1000 / 60): number {
    let n = 0;
    while (this._frame && n < maxFrames) {
      this.step(ms);
      n++;
    }
    return n;
  }
}
