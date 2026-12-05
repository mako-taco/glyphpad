import { benchState } from './frame/bench-state.js';
import { FrameScheduler } from './frame/scheduler.js';
import { TestClock } from './frame/test-clock.js';
import { createGLSpy, type GLSpy } from './render/gl-spy.js';
import type { EditorView } from './view/editor-view.js';
import { DOM_DELTA_PIXEL } from './view/scroll.js';

// Benchmark and test hooks (benchmark plan §4.6). They exist only in `__BENCH__` builds (the
// benchmark bundle and tests); in production `bench` is null and everything here is dropped.
// The per-frame counters are not here: they live in `view.stats` in every build.

export interface BenchHooks {
  /** Replaces rAF and the idle scheduler of a document with a steppable clock (lockstep mode). */
  useTestClock(doc?: object): TestClock;
  /** Feeds a wheel event into the view's input path. Returns whether the view handled it. */
  injectWheel(view: EditorView, deltaX: number, deltaY: number, deltaMode?: number, shiftKey?: boolean, time?: number): boolean;
  /** Drags a scrollbar thumb: grab at `grab` device px into the thumb, move to `pos` along the track. */
  injectThumbDrag(view: EditorView, axis: 'vertical' | 'horizontal', grab: number, pos: number): void;
  injectThumbRelease(view: EditorView): void;
  /** Wraps a context with the GL spy (pass `wrapContext: (gl) => spy.gl` to a Device). */
  createGLSpy(gl: WebGL2RenderingContext): GLSpy;
  /** Turns per-frame performance.mark/measure on or off (profiling runs only). */
  setMarks(on: boolean): void;
  /** Turns the stage-timing clock on or off (off for allocation runs: each read boxes 16 B). */
  setClock(on: boolean): void;
  /** Pins FrameInfo.scrollVelocity (CSS px/s), and scrollDelta to match, for golden tests of GPU passes; null unpins it. */
  pinScrollVelocity(view: EditorView, velocity: { x: number; y: number } | null): void;
  TestClock: typeof TestClock;
}

const hooks: BenchHooks = {
  useTestClock(doc?: object) {
    const clock = new TestClock();
    FrameScheduler.of(doc)._setHost(clock);
    return clock;
  },
  injectWheel(view, deltaX, deltaY, deltaMode = DOM_DELTA_PIXEL, shiftKey = false, time) {
    return view._wheel(deltaX, deltaY, deltaMode, shiftKey, time ?? view.scheduler.host.now());
  },
  injectThumbDrag(view, axis, grab, pos) {
    const a = axis === 'vertical' ? 1 : 2;
    view._scrollbarDragStart(a, grab);
    view._scrollbarDrag(a, pos);
  },
  injectThumbRelease(view) {
    view._scrollbarDragEnd();
  },
  createGLSpy,
  setMarks(on) {
    benchState.marks = on;
  },
  setClock(on) {
    benchState.clock = on;
  },
  pinScrollVelocity(view, velocity) {
    const pin = view._velocityPin;
    pin[0] = velocity ? 1 : 0;
    pin[1] = velocity?.x ?? 0;
    pin[2] = velocity?.y ?? 0;
    view.requestFrame();
  },
  TestClock,
};

/** Benchmark hooks, or null outside `__BENCH__` builds. */
export const bench: BenchHooks | null = __BENCH__ ? hooks : null;
