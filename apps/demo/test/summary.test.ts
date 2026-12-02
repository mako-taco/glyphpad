import { describe, expect, it } from 'vitest';
import { METRICS_SCHEMA, METRICS_VERSION, type MetricsExport, type WheelRecord } from '../src/metrics/schema.js';
import { formatSummary, pct, summarize } from '../src/metrics/summary.js';

const STAGES = ['sample', 'drain', 'update', 'layout', 'build', 'raster', 'upload', 'draw', 'dom'];

function wheel(t: number, deltaY: number, tick: number): WheelRecord {
  return { t, tick, deltaX: 0, deltaY, deltaZ: 0, deltaMode: 0, wheelDeltaX: 0, wheelDeltaY: -deltaY * 3, shiftKey: false, ctrlKey: false, cancelable: true, defaultPrevented: true };
}

/** 120 display frames at 120 Hz with one 50 ms hitch, one editor frame each, and a trackpad flick. */
function fixture(): MetricsExport {
  const ticks = [];
  let t = 0;
  for (let i = 0; i < 120; i++) {
    const dt = i === 0 ? 0 : i === 60 ? 50 : 1000 / 120;
    t += dt;
    ticks.push({ t, dt, editorFrames: 1, wheelEvents: 0 });
  }
  const frames = ticks.map((_, i) => ({
    tick: i,
    cpuMs: i === 60 ? 3 : 0.1,
    stages: STAGES.map((_name, s) => (s === 7 ? 0.08 : 0.002)),
    counters: [0, 0, 0, 0, i === 60 ? 4096 : 40, 0, 0, 1, 1, 0, 0, i === 60 ? 3 : 0, 2000, 0, 0, 0, 0],
    scrollTop: i * 2,
    scrollLeft: 0,
  }));
  const w: WheelRecord[] = [];
  // 250 ms swipe at 4 ms intervals ramping up, then a decaying momentum tail.
  let et = 10;
  for (let k = 0; k < 60; k++, et += 4) w.push(wheel(et, 0.5 + k * 0.5, Math.floor(et / (1000 / 120))));
  for (let d = 30; d > 0.5; d *= 0.9, et += 4) w.push(wheel(et, Math.round(d * 2) / 2, Math.floor(et / (1000 / 120))));
  for (const e of w) if (ticks[e.tick]) ticks[e.tick]!.wheelEvents++;
  return {
    schema: METRICS_SCHEMA,
    version: METRICS_VERSION,
    recordedAt: '2026-12-02T22:00:00.000Z',
    durationMs: t,
    env: {
      userAgent: 'test',
      platform: 'macOS',
      webglVendor: 'Google Inc. (Apple)',
      webglRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
      webglVersion: 'WebGL 2.0',
      dpr: 2,
      refreshHz: 120,
      screen: { width: 1512, height: 982 },
      viewport: { width: 1512, height: 860 },
      canvas: { width: 3024, height: 1640, cssWidth: 1512, cssHeight: 820 },
      font: { family: 'JetBrains Mono', sizePx: 28, cellW: 17, lineH: 39 },
      doc: { key: 'lines', lines: 1_000_000, chars: 68_000_000 },
      statsOverlay: false,
      prefersReducedMotion: false,
      url: 'https://example.test/?record',
    },
    stageNames: STAGES,
    counterNames: [],
    ticks,
    frames,
    wheel: w,
    longAnimationFrames: [{ start: ticks[59]!.t, duration: 52, blockingDuration: 2, renderStart: 0, styleAndLayoutStart: 0, scripts: [{ invoker: 'x', sourceURL: '', duration: 3, forcedStyleAndLayoutDuration: 1.5 }] }],
  };
}

describe('metrics summary', () => {
  it('percentiles use the nearest rank', () => {
    const a = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(pct(a, 50)).toBe(50);
    expect(pct(a, 99)).toBe(99);
    expect(pct(a, 100)).toBe(100);
    expect(pct([], 50)).toBe(0);
  });

  it('finds the refresh period, long frames and the worst frame', () => {
    const s = summarize(fixture());
    expect(s.periodMs).toBeCloseTo(1000 / 120);
    expect(s.longFrames).toBe(1);
    expect(s.droppedFrames).toBe(5);
    expect(s.frameInterval.max).toBe(50);
    expect(s.worst[0]).toMatchObject({ tick: 60, dt: 50, cpuMs: 3, uploadBytes: 4096, scrollDelta: 2, loafMs: 52, forcedLayoutMs: 1.5 });
    expect(s.uploadBytesPerFrame.max).toBe(4096);
    expect(s.cpu.p50).toBeCloseTo(0.1);
  });

  it('measures the wheel stream and infers the momentum tail', () => {
    const s = summarize(fixture());
    expect(s.wheel.gestures).toBe(1);
    expect(s.wheel.ratePerSec).toBeCloseTo(250, 0);
    expect(s.wheel.deltaModes).toEqual({ 0: s.wheel.events });
    expect(s.wheel.momentumGestures).toBe(1);
    expect(s.wheel.momentumEvents).toBeGreaterThan(20);
    expect(s.wheel.fractionalShare).toBeGreaterThan(0.3);
    expect(s.wheel.perFrame.max).toBeGreaterThanOrEqual(2);
  });

  it('formats a paste-able summary', () => {
    const text = formatSummary(fixture());
    expect(text).toContain('ANGLE Metal Renderer: Apple M2');
    expect(text).toContain('DPR 2 · canvas 3024×1640');
    expect(text).toContain('long 1, dropped 5');
    expect(text.split('\n').length).toBeLessThan(25);
  });

  it('reports frames with GPU passes, their GPU time and the display frames they ran in', () => {
    const ex = fixture();
    ex.counterNames = Array.from({ length: 17 }, (_, i) => `c${i}`).concat(['passes', 'activeHolds', 'gpuPassUs']);
    ex.env.effects = { motionBlur: 0.5 };
    // Blur on frames 55–64 (the 50 ms hitch is tick 60), GPU timings arriving for some of them.
    ex.frames.forEach((f, i) => f.counters.push(i >= 55 && i < 65 ? 1 : 0, 0, i >= 57 && i < 65 ? 400 + i : i >= 55 && i < 65 ? -1 : 0));
    const ps = summarize(ex).passes!;
    expect(ps.editorFrames).toBe(10);
    expect(ps.gpuSamples).toBe(8);
    expect(ps.gpuUs!.max).toBe(464);
    expect(ps.ticks).toBe(10);
    expect(ps.longFrames).toBe(1);
    expect(ps.droppedFrames).toBe(5);
    const text = formatSummary(ex);
    expect(text).toContain('effects: motion blur on, strength 0.5');
    expect(text).toContain('GPU passes: 10 editor frames');
    expect(text).toContain('(8 timer queries)');
    // Exports from before GPU passes have no `passes` counter.
    expect(summarize(fixture()).passes).toBeNull();
  });
});
