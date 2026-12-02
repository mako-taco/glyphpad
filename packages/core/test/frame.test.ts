import { describe, expect, it } from 'vitest';
import {
  C_DRAW_CALLS,
  C_INSTANCES,
  COUNTER_COUNT,
  COUNTER_NAMES,
  FrameScheduler,
  FrameStats,
  InstanceStreams,
  MERGE_GAP,
  ROW_DIRTY,
  ROW_TEXEL_DIRTY,
  RowTable,
  STAGE_BUILD,
  STAGE_COUNT,
  STAGE_NAMES,
  STREAM_CELL,
  STREAM_GLYPH,
  easeOut,
  isNotchedWheel,
  normalizeWheel,
  scrollForThumb,
  thumb,
  thumbGeometry,
  type FrameBudgetGroup,
  type FrameClient,
} from '../src/index.js';
import { TestClock } from '../src/frame/test-clock.js';

describe('RowTable', () => {
  it('maps a window of lines to slots and keeps slots of rows that stay', () => {
    const t = new RowTable(4);
    expect(t.setWindow(10, 3)).toBe(3);
    const s11 = t.slotOf(11);
    const s12 = t.slotOf(12);
    expect(t.flags[s11]! & ROW_DIRTY).toBe(ROW_DIRTY);
    expect(t.setWindow(11, 3)).toBe(1);
    expect(t.slotOf(11)).toBe(s11);
    expect(t.slotOf(12)).toBe(s12);
    expect(t.slotOf(10)).toBe(-1);
    expect(t.releasedCount).toBe(1);
    expect(t.live).toBe(3);
  });

  it('grows past its initial capacity', () => {
    const t = new RowTable(2);
    t.setWindow(0, 50);
    expect(t.capacity).toBeGreaterThanOrEqual(50);
    const seen = new Set<number>();
    for (let l = 0; l < 50; l++) seen.add(t.slotOf(l));
    expect(seen.size).toBe(50);
  });

  it('a slot released and re-acquired keeps its instance storage for reuse', () => {
    const t = new RowTable(2);
    t.setWindow(0, 2);
    const s = t.slotOf(0);
    t.instStart[s] = 64;
    t.instCap[s] = 32;
    t.setWindow(1, 2); // line 0 leaves, line 2 takes the freed slot
    expect(t.slotOf(2)).toBe(s);
    expect(t.line[s]).toBe(2);
    expect(t.instStart[s]).toBe(64);
    expect(t.flags[s]! & (ROW_DIRTY | ROW_TEXEL_DIRTY)).toBe(ROW_DIRTY | ROW_TEXEL_DIRTY);
  });

  it('rebuilds the window after slot lines change', () => {
    const t = new RowTable(8);
    t.setWindow(0, 4);
    const s1 = t.slotOf(1);
    const s2 = t.slotOf(2);
    t.line[s2] = 1; // an edit joined lines 1 and 2: duplicate
    t.line[t.slotOf(3)!] = 2;
    t.rebuildWindow();
    expect(t.slotOf(1)).toBe(Math.min(s1, s2));
    for (let l = 0; l < 4; l++) expect(t.line[t.slotOf(l)]).toBe(l);
    expect(t.live).toBe(4);
  });
});

describe('InstanceStreams', () => {
  it('allocates by size class and reuses freed blocks', () => {
    const s = new InstanceStreams(64);
    expect(InstanceStreams.classSize(1)).toBe(32);
    expect(InstanceStreams.classSize(33)).toBe(64);
    const a = s.alloc(10);
    const b = s.alloc(40);
    expect([a, b]).toEqual([0, 32]);
    expect(s.top).toBe(96);
    expect(s.capacity).toBeGreaterThanOrEqual(96);
    s.glyph[a] = 7;
    s.free(a, 32, 1);
    expect(s.glyph[a]).toBe(0);
    expect(s.alloc(20)).toBe(a);
    expect(() => s.alloc(20_000)).toThrow(RangeError);
  });

  it('merges dirty runs across small gaps', () => {
    const s = new InstanceStreams();
    s.markDirty(STREAM_CELL, 500, 510);
    s.markDirty(STREAM_CELL, 0, 10);
    s.markDirty(STREAM_CELL, 10 + MERGE_GAP, 100);
    s.markDirty(STREAM_CELL, 2000, 2001);
    expect(s.hasDirty(STREAM_GLYPH)).toBe(false);
    expect(s.mergeRuns(STREAM_CELL)).toBe(3);
    expect(Array.from(s.merged.subarray(0, 6))).toEqual([0, 100, 500, 510, 2000, 2001]);
    expect(s.hasDirty(STREAM_CELL)).toBe(false);
  });
});

describe('FrameStats', () => {
  it('records stage timings and counters per frame', () => {
    const st = new FrameStats();
    expect(STAGE_NAMES.length).toBe(STAGE_COUNT);
    expect(COUNTER_NAMES.length).toBe(COUNTER_COUNT);
    for (let f = 0; f < 10; f++) {
      st.begin();
      st.stage(STAGE_BUILD, f);
      st.counters[C_DRAW_CALLS] = 2;
      st.counters[C_INSTANCES] = 100;
      st.end(f < 9 ? 1 : 9);
    }
    expect(st.frames).toBe(10);
    expect(st.overBudget).toBe(1);
    expect(st.totals[C_DRAW_CALLS]).toBe(20);
    expect(st.percentile(50)).toBe(1);
    expect(st.percentile(100)).toBe(9);
    expect(st.percentile(100, STAGE_BUILD)).toBe(9);
    const sum = st.summary();
    expect(sum.totals['drawCalls']).toBe(20);
    expect(sum.stages['build']!.max).toBe(9);
  });

  it('keeps a ring of the last 240 frames', () => {
    const st = new FrameStats();
    for (let f = 0; f < 300; f++) {
      st.begin();
      st.end(f);
    }
    expect(st.recorded).toBe(240);
    expect(st.percentile(0)).toBe(60);
  });
});

class Client implements FrameClient {
  _needsFrame = false;
  _focused = false;
  _visible = true;
  runs = 0;
  onFrame: (() => void) | null = null;
  constructor(readonly _budget: FrameBudgetGroup | null = null) {}
  _runFrame(): void {
    this.runs++;
    this.onFrame?.();
  }
}

describe('FrameScheduler', () => {
  it('runs no frames while nothing is dirty and coalesces requests into one frame', () => {
    const clock = new TestClock();
    const s = new FrameScheduler(clock);
    const c = new Client();
    s.register(c);
    expect(clock.settle()).toBe(0);
    s.request(c);
    s.request(c);
    s.request(c);
    expect(clock.settle()).toBe(1);
    expect(c.runs).toBe(1);
    expect(s.framePending).toBe(false);
  });

  it('runs focused clients first and skips invisible ones', () => {
    const clock = new TestClock();
    const s = new FrameScheduler(clock);
    const order: string[] = [];
    const a = new Client();
    const b = new Client();
    const hidden = new Client();
    hidden._visible = false;
    b._focused = true;
    a.onFrame = () => order.push('a');
    b.onFrame = () => order.push('b');
    for (const c of [a, b, hidden]) {
      s.register(c);
      s.request(c);
    }
    clock.step();
    expect(order).toEqual(['b', 'a']);
    expect(hidden.runs).toBe(0);
    expect(s.framePending).toBe(false);
  });

  it('a request made during a frame schedules the next frame', () => {
    const clock = new TestClock();
    const s = new FrameScheduler(clock);
    const c = new Client();
    let left = 3;
    c.onFrame = () => {
      if (--left > 0) s.request(c);
    };
    s.register(c);
    s.request(c);
    expect(clock.settle()).toBe(3);
  });

  it('defers clients of a shared device past its budget to the next frame', () => {
    const clock = new TestClock();
    const s = new FrameScheduler(clock);
    const budget: FrameBudgetGroup = { shared: true, budgetMs: 1, _spent: 0 };
    const a = new Client(budget);
    const b = new Client(budget);
    a.onFrame = () => {
      const t = performance.now();
      while (performance.now() - t < 2);
    };
    s.register(a);
    s.register(b);
    s.request(a);
    s.request(b);
    clock.step();
    expect(a.runs + b.runs).toBe(1);
    clock.settle();
    expect([a.runs, b.runs]).toEqual([1, 1]);
  });

  it('runs idle tasks in slices until they finish', () => {
    const clock = new TestClock();
    const s = new FrameScheduler(clock);
    let left = 5;
    s.requestIdle({ _idle: () => --left > 0 });
    expect(clock.flushIdle()).toBeGreaterThanOrEqual(1);
    expect(left).toBe(0);
    expect(s.idleTasks.length).toBe(0);
    expect(s.idleSlices).toBeGreaterThanOrEqual(1);
  });
});

describe('scroll math', () => {
  it('normalizes wheel deltas to device px', () => {
    expect(normalizeWheel(3, 1, 2, 40, 800)).toBe(120);
    expect(normalizeWheel(1, 2, 2, 40, 800)).toBe(800);
    expect(normalizeWheel(10, 0, 2, 40, 800)).toBe(20);
  });

  it('tells notched wheels from trackpads', () => {
    expect(isNotchedWheel(0, 3, 1)).toBe(true);
    expect(isNotchedWheel(0, 100, 0)).toBe(true);
    expect(isNotchedWheel(0, 4.5, 0)).toBe(false);
    expect(isNotchedWheel(2, 100, 0)).toBe(false);
    // Trackpad deltas on a 0.5 px grid (Retina) stay precise: the check is on CSS px, not device px.
    expect(isNotchedWheel(0, 25.5, 0)).toBe(false);
    expect(isNotchedWheel(0, normalizeWheel(25.5, 0, 2, 40, 1000), 0)).toBe(true);
  });

  it('computes thumb geometry and inverts it', () => {
    thumbGeometry(100, 100, 100, 0, 10);
    expect(thumb.size).toBe(0);
    thumbGeometry(100, 100, 1000, 450, 10);
    expect(thumb.size).toBe(10);
    expect(thumb.pos).toBeCloseTo(45);
    expect(scrollForThumb(100, 100, 1000, thumb.pos, 10)).toBeCloseTo(450);
    // 10M lines at 20 px: the minimum thumb applies and the ends map exactly.
    const content = 10_000_000 * 20;
    thumbGeometry(1000, 1000, content, content, 24);
    expect(thumb.size).toBe(24);
    expect(thumb.pos).toBe(976);
    expect(scrollForThumb(1000, 1000, content, 976, 24)).toBe(content - 1000);
  });

  it('eases out', () => {
    expect(easeOut(0)).toBe(0);
    expect(easeOut(1)).toBe(1);
    expect(easeOut(0.5)).toBeGreaterThan(0.5);
  });
});

describe('RowTable storage', () => {
  it('dropStorage forgets instance storage after a stream reset', () => {
    const t = new RowTable(4);
    t.setWindow(0, 2);
    t.instStart[t.slotOf(0)] = 32;
    t.clear();
    t.dropStorage();
    t.setWindow(0, 2);
    expect(t.instStart[t.slotOf(0)]).toBe(-1);
  });
});
