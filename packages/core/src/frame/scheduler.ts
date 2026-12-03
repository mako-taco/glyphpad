// Page-level frame and idle scheduling (plan §3.1, §7.6.2). One FrameScheduler per document owns the
// single requestAnimationFrame callback for every editor on the page, private-Device or shared. A
// frame is scheduled only when some client asked for one; with nothing dirty, the page runs no
// frames at all. Idle work runs in slices of at most IDLE_SLICE_MS and yields early on pending input.
//
// The host (clock, rAF, idle callback) is injectable: the benchmark and test builds replace it with
// a steppable clock (benchmark plan §4.6).

import { frameClock } from './clock.js';

export interface FrameHost {
  now(): number;
  requestFrame(cb: (time: number) => void): void;
  requestIdle(cb: () => void): void;
  inputPending(): boolean;
  /** Runs `cb` once after `ms` milliseconds of this host's time; returns an id for `clearTimer`. */
  setTimer(cb: () => void, ms: number): number;
  clearTimer(id: number): void;
}

/** A device budget shared by the Surfaces of one GpuDevice (plan §7.6.2). */
export interface FrameBudgetGroup {
  readonly shared: boolean;
  budgetMs: number;
  /** CPU ms spent by this group's clients in the current frame. */
  _spent: number;
}

export interface FrameClient {
  /** Set by `request`; cleared just before `_runFrame`. */
  _needsFrame: boolean;
  /** Focused clients run first (plan §7.6.2). */
  readonly _focused: boolean;
  /** Clients that are off screen wait until they become visible. */
  readonly _visible: boolean;
  readonly _budget: FrameBudgetGroup | null;
  _runFrame(time: number): void;
}

export interface IdleTask {
  /** Runs work until `deadline` (performance.now ms); returns true while more work remains. */
  _idle(deadline: number): boolean;
}

export const IDLE_SLICE_MS = 4;

/** @cold */
function defaultHost(): FrameHost {
  const g = globalThis as unknown as {
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    scheduler?: { postTask?: (cb: () => void, o: { priority: string }) => unknown };
    requestIdleCallback?: (cb: () => void) => number;
    navigator?: { scheduling?: { isInputPending?: () => boolean } };
  };
  const postOpts = { priority: 'background' };
  let channel: MessageChannel | null = null;
  let channelCb: (() => void) | null = null;
  return {
    now: () => performance.now(),
    requestFrame: (cb) => {
      if (g.requestAnimationFrame) g.requestAnimationFrame(cb);
      else setTimeout(() => cb(performance.now()), 16);
    },
    requestIdle: (cb) => {
      if (g.scheduler?.postTask) g.scheduler.postTask(cb, postOpts);
      else if (g.requestIdleCallback) g.requestIdleCallback(cb);
      else {
        if (!channel) {
          channel = new MessageChannel();
          channel.port1.addEventListener('message', () => channelCb?.());
          channel.port1.start();
        }
        channelCb = cb;
        channel.port2.postMessage(0);
      }
    },
    inputPending: () => g.navigator?.scheduling?.isInputPending?.() ?? false,
    setTimer: (cb, ms) => setTimeout(cb, ms) as unknown as number,
    clearTimer: (id) => clearTimeout(id),
  };
}

/** @hot Removes item `i`, keeping order, without allocating (unlike `splice`). */
function removeAt<T>(a: T[], i: number): void {
  for (let j = i + 1; j < a.length; j++) a[j - 1] = a[j]!;
  a.length--;
}

const schedulers = new WeakMap<object, FrameScheduler>();

export class FrameScheduler {
  host: FrameHost;
  readonly clients: FrameClient[] = [];
  readonly idleTasks: IdleTask[] = [];
  /** Frames run since creation. */
  frame = 0;
  /** Idle slices run, and the longest slice in ms, since the counters were last taken. */
  idleSlices = 0;
  maxSliceMs = 0;
  private _framePending = false;
  private _idlePending = false;
  private _rr = 0;
  private _inFrame = false;
  private readonly _tick: (time: number) => void;
  private readonly _idleTick: () => void;

  constructor(host: FrameHost = defaultHost()) {
    this.host = host;
    this._tick = (time) => this._runFrame(time);
    this._idleTick = () => this._runIdle();
  }

  /** @cold The scheduler of a document (one per page; iframes get their own, §7.6.4). */
  static of(doc: object = globalThis.document ?? globalThis): FrameScheduler {
    let s = schedulers.get(doc);
    if (!s) {
      s = new FrameScheduler();
      schedulers.set(doc, s);
    }
    return s;
  }

  /** @cold Replaces the clock (test clock in benchmark and test builds). */
  _setHost(host: FrameHost): void {
    this.host = host;
    this._framePending = false;
    this._idlePending = false;
    if (this._anyWantsFrame()) this._schedule();
    if (this.idleTasks.length > 0) this._scheduleIdle();
  }

  /** @cold */
  register(c: FrameClient): void {
    if (this.clients.indexOf(c) < 0) this.clients.push(c);
  }

  /** @cold */
  unregister(c: FrameClient): void {
    const i = this.clients.indexOf(c);
    if (i >= 0) this.clients.splice(i, 1);
    const t = this.idleTasks.indexOf(c as unknown as IdleTask);
    if (t >= 0) this.idleTasks.splice(t, 1);
  }

  /** @hot Asks for a frame for `c`. Several requests before the frame coalesce into one. */
  request(c: FrameClient): void {
    c._needsFrame = true;
    if (!this._inFrame) this._schedule();
  }

  /** Whether a frame is scheduled (for tests: idle pages schedule none). */
  get framePending(): boolean {
    return this._framePending;
  }

  /** @hot Adds an idle task; it stays until its `_idle` returns false. */
  requestIdle(task: IdleTask): void {
    if (this.idleTasks.indexOf(task) < 0) this.idleTasks.push(task);
    this._scheduleIdle();
  }

  /** @hot */
  private _schedule(): void {
    if (this._framePending) return;
    this._framePending = true;
    this.host.requestFrame(this._tick);
  }

  /** @hot */
  private _scheduleIdle(): void {
    if (this._idlePending) return;
    this._idlePending = true;
    this.host.requestIdle(this._idleTick);
  }

  /** @hot */
  private _anyWantsFrame(): boolean {
    for (let i = 0; i < this.clients.length; i++) if (this.clients[i]!._needsFrame) return true;
    return false;
  }

  /** @hot */
  private _runFrame(time: number): void {
    this._framePending = false;
    this._inFrame = true;
    this.frame++;
    const n = this.clients.length;
    for (let i = 0; i < n; i++) {
      const b = this.clients[i]!._budget;
      if (b) b._spent = 0;
    }
    // Focused clients first, then the rest round-robin so none starve under a device budget.
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 0; k < n; k++) {
        const c = this.clients[(this._rr + k) % n]!;
        if (!c._needsFrame || c._focused !== (pass === 0) || !c._visible) continue;
        const b = c._budget;
        if (b !== null && b.shared && b._spent >= b.budgetMs) continue;
        c._needsFrame = false;
        const t0 = b !== null && b.shared ? frameClock() : 0;
        c._runFrame(time);
        if (b !== null && b.shared) b._spent += frameClock() - t0;
      }
    }
    if (n > 0) this._rr = (this._rr + 1) % n;
    this._inFrame = false;
    if (this._anyVisibleWantsFrame()) this._schedule();
  }

  /** @hot */
  private _anyVisibleWantsFrame(): boolean {
    for (let i = 0; i < this.clients.length; i++) {
      const c = this.clients[i]!;
      if (c._needsFrame && c._visible) return true;
    }
    return false;
  }

  /** @hot */
  private _runIdle(): void {
    this._idlePending = false;
    const start = performance.now();
    const deadline = start + IDLE_SLICE_MS;
    let i = 0;
    while (i < this.idleTasks.length) {
      const more = this.idleTasks[i]!._idle(deadline);
      if (!more) removeAt(this.idleTasks, i);
      else i++;
      if (performance.now() >= deadline || this.host.inputPending()) break;
    }
    const ms = performance.now() - start;
    this.idleSlices++;
    if (ms > this.maxSliceMs) this.maxSliceMs = ms;
    if (this.idleTasks.length > 0) this._scheduleIdle();
  }
}
