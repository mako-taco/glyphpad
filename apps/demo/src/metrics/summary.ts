import type { MetricsExport } from './schema.js';

// Summary of a metrics export, shared by the demo's "copy summary" button and
// scripts/summarize-metrics.ts. No DOM: it runs in Node too.

/** Wheel events further apart than this start a new gesture (the editor uses the same gap). */
export const GESTURE_GAP_MS = 150;
/** Upload counters are the first 7 per-frame counters. */
const UPLOAD_COUNTERS = 7;
const C_ROWS_LAID_OUT = 11;

export interface Pcts {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface WorstFrame {
  tick: number;
  t: number;
  dt: number;
  cpuMs: number;
  uploadBytes: number;
  wheelEvents: number;
  scrollDelta: number;
  /** Long Animation Frame overlapping this display frame, if any. */
  loafMs: number;
  forcedLayoutMs: number;
}

export interface MetricsSummary {
  durationS: number;
  ticks: number;
  editorFrames: number;
  refreshHz: number;
  periodMs: number;
  frameInterval: Pcts;
  cpu: Pcts;
  stagesP95: Record<string, number>;
  /** Display frames longer than 1.5 refresh periods. */
  longFrames: number;
  /** Refresh periods missed in total (a 3-period interval misses 2). */
  droppedFrames: number;
  uploadBytesPerFrame: { mean: number; max: number };
  rowsLaidOutPerFrame: number;
  wheel: {
    events: number;
    gestures: number;
    /** Events per second while a gesture is active. */
    ratePerSec: number;
    perFrame: { mean: number; max: number };
    deltaModes: Record<string, number>;
    absDeltaY: Pcts;
    /** Share of pixel-mode events with a non-integer delta (trackpads on Retina). */
    fractionalShare: number;
    /** Inferred: gestures ending in a decaying tail, and the events in those tails. */
    momentumGestures: number;
    momentumEvents: number;
  };
  longAnimationFrames: number;
  /** Editor frames that ran GPU passes (counter `passes`); null for exports without the counter. */
  passes: PassSummary | null;
  worst: WorstFrame[];
}

export interface PassSummary {
  editorFrames: number;
  cpu: Pcts;
  /** Post-chain GPU µs from timer queries (counter `gpuPassUs`); null when never measured. */
  gpuUs: Pcts | null;
  gpuSamples: number;
  /** Display frames that ran a pass: their intervals, and long and dropped frames among them. */
  ticks: number;
  frameInterval: Pcts;
  longFrames: number;
  droppedFrames: number;
}

/** Nearest-rank percentile of an ascending array. */
export function pct(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))]!;
}

function pcts(values: number[]): Pcts {
  const s = values.slice().sort((a, b) => a - b);
  return { p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s.length ? s[s.length - 1]! : 0 };
}

export function summarize(ex: MetricsExport, worstCount = 5): MetricsSummary {
  const ticks = ex.ticks;
  const intervals = ticks.slice(1).map((t) => t.dt);
  const period = intervals.length ? pct(intervals.slice().sort((a, b) => a - b), 50) : 1000 / 60;
  let longFrames = 0;
  let dropped = 0;
  for (const dt of intervals) {
    if (dt > period * 1.5) longFrames++;
    dropped += Math.max(0, Math.round(dt / period) - 1);
  }

  const tickCpu = new Float64Array(ticks.length);
  const tickUpload = new Float64Array(ticks.length);
  const tickTop = new Float64Array(ticks.length).fill(Number.NaN);
  let uploadSum = 0;
  let uploadMax = 0;
  let rows = 0;
  for (const f of ex.frames) {
    let up = 0;
    for (let c = 0; c < UPLOAD_COUNTERS; c++) up += f.counters[c] ?? 0;
    uploadSum += up;
    if (up > uploadMax) uploadMax = up;
    rows += f.counters[C_ROWS_LAID_OUT] ?? 0;
    if (f.tick >= 0 && f.tick < ticks.length) {
      tickCpu[f.tick] = tickCpu[f.tick]! + f.cpuMs;
      tickUpload[f.tick] = tickUpload[f.tick]! + up;
      tickTop[f.tick] = f.scrollTop;
    }
  }
  const stagesP95: Record<string, number> = {};
  ex.stageNames.forEach((name, s) => (stagesP95[name] = pcts(ex.frames.map((f) => f.stages[s] ?? 0)).p95));

  // Wheel gestures.
  const w = ex.wheel;
  const modes: Record<string, number> = {};
  let fractional = 0;
  let pixel = 0;
  let gestures = 0;
  let activeMs = 0;
  let activeEvents = 0;
  let momentumGestures = 0;
  let momentumEvents = 0;
  let start = 0;
  const closeGesture = (end: number): void => {
    const n = end - start;
    if (n <= 0) return;
    gestures++;
    if (n >= 2) {
      activeMs += w[end - 1]!.t - w[start]!.t;
      activeEvents += n - 1;
    }
    let peak = start;
    for (let i = start; i < end; i++) if (mag(w[i]!) > mag(w[peak]!)) peak = i;
    const tail = end - 1 - peak;
    if (tail >= 8 && mag(w[end - 1]!) < 0.25 * mag(w[peak]!)) {
      let decaying = 0;
      for (let i = peak + 1; i < end; i++) if (mag(w[i]!) <= mag(w[i - 1]!) * 1.05) decaying++;
      if (decaying >= tail * 0.8) {
        momentumGestures++;
        momentumEvents += tail;
      }
    }
  };
  for (let i = 0; i < w.length; i++) {
    const e = w[i]!;
    modes[e.deltaMode] = (modes[e.deltaMode] ?? 0) + 1;
    if (e.deltaMode === 0) {
      pixel++;
      if (!Number.isInteger(e.deltaY) || !Number.isInteger(e.deltaX)) fractional++;
    }
    if (i > 0 && e.t - w[i - 1]!.t > GESTURE_GAP_MS) {
      closeGesture(i);
      start = i;
    }
  }
  closeGesture(w.length);
  const perTick = ticks.map((t) => t.wheelEvents);
  const activeTicks = perTick.filter((n) => n > 0);

  // Worst display frames by interval.
  const loafs = ex.longAnimationFrames;
  const order = intervals.map((dt, i) => [dt, i + 1] as const).sort((a, b) => b[0] - a[0]);
  const worst: WorstFrame[] = [];
  for (const [dt, i] of order.slice(0, worstCount)) {
    const t = ticks[i]!;
    let prevTop = Number.NaN;
    for (let k = i - 1; k >= 0 && Number.isNaN(prevTop); k--) prevTop = tickTop[k]!;
    const loaf = loafs.find((l) => l.start < t.t && l.start + l.duration > t.t - dt);
    worst.push({
      tick: i,
      t: t.t,
      dt,
      cpuMs: tickCpu[i]!,
      uploadBytes: tickUpload[i]!,
      wheelEvents: t.wheelEvents,
      scrollDelta: Number.isNaN(tickTop[i]!) || Number.isNaN(prevTop) ? 0 : tickTop[i]! - prevTop,
      loafMs: loaf?.duration ?? 0,
      forcedLayoutMs: loaf ? loaf.scripts.reduce((a, s) => a + s.forcedStyleAndLayoutDuration, 0) : 0,
    });
  }

  const nf = ex.frames.length;
  return {
    passes: summarizePasses(ex, period),
    durationS: ex.durationMs / 1000,
    ticks: ticks.length,
    editorFrames: nf,
    refreshHz: ex.env.refreshHz,
    periodMs: period,
    frameInterval: pcts(intervals),
    cpu: pcts(ex.frames.map((f) => f.cpuMs)),
    stagesP95,
    longFrames,
    droppedFrames: dropped,
    uploadBytesPerFrame: { mean: nf ? uploadSum / nf : 0, max: uploadMax },
    rowsLaidOutPerFrame: nf ? rows / nf : 0,
    wheel: {
      events: w.length,
      gestures,
      ratePerSec: activeMs > 0 ? (activeEvents * 1000) / activeMs : 0,
      perFrame: { mean: activeTicks.length ? activeTicks.reduce((a, b) => a + b, 0) / activeTicks.length : 0, max: Math.max(0, ...perTick) },
      deltaModes: modes,
      absDeltaY: pcts(w.map((e) => Math.abs(e.deltaY))),
      fractionalShare: pixel ? fractional / pixel : 0,
      momentumGestures,
      momentumEvents,
    },
    longAnimationFrames: loafs.length,
    worst,
  };
}

function summarizePasses(ex: MetricsExport, period: number): PassSummary | null {
  const cPasses = ex.counterNames.indexOf('passes');
  const cGpu = ex.counterNames.indexOf('gpuPassUs');
  if (cPasses < 0) return null;
  const frames = ex.frames.filter((f) => (f.counters[cPasses] ?? 0) > 0);
  const gpu = cGpu < 0 ? [] : frames.map((f) => f.counters[cGpu] ?? -1).filter((us) => us > 0);
  const ticks = [...new Set(frames.map((f) => f.tick))].filter((i) => i > 0 && i < ex.ticks.length);
  const intervals = ticks.map((i) => ex.ticks[i]!.dt);
  let longFrames = 0;
  let dropped = 0;
  for (const dt of intervals) {
    if (dt > period * 1.5) longFrames++;
    dropped += Math.max(0, Math.round(dt / period) - 1);
  }
  return {
    editorFrames: frames.length,
    cpu: pcts(frames.map((f) => f.cpuMs)),
    gpuUs: gpu.length ? pcts(gpu) : null,
    gpuSamples: gpu.length,
    ticks: ticks.length,
    frameInterval: pcts(intervals),
    longFrames,
    droppedFrames: dropped,
  };
}

function mag(e: { deltaX: number; deltaY: number }): number {
  return Math.max(Math.abs(e.deltaX), Math.abs(e.deltaY));
}

const f1 = (n: number): string => n.toFixed(1);
const f2 = (n: number): string => n.toFixed(2);
const p = (x: Pcts, f = f1): string => `p50 ${f(x.p50)} p95 ${f(x.p95)} p99 ${f(x.p99)} max ${f(x.max)}`;

function passLines(ex: MetricsExport, s: MetricsSummary): string[] {
  const blur = ex.env.effects?.motionBlur;
  const out: string[] = [];
  if (ex.env.effects) out.push(`effects: motion blur ${blur === null || blur === undefined ? 'off' : `on, strength ${blur}`}`);
  const ps = s.passes;
  if (!ps || ps.editorFrames === 0) return out;
  const gpu = ps.gpuUs ? `GPU µs ${p(ps.gpuUs, (n) => String(Math.round(n)))} (${ps.gpuSamples} timer queries)` : 'GPU time unknown (no EXT_disjoint_timer_query_webgl2)';
  out.push(`GPU passes: ${ps.editorFrames} editor frames, CPU ms ${p(ps.cpu, f2)} · ${gpu}`);
  out.push(`  display frames with passes: ${ps.ticks}, interval ms ${p(ps.frameInterval)} · long ${ps.longFrames}, dropped ${ps.droppedFrames}`);
  return out;
}

/** Plain-text summary for pasting into chat. */
export function formatSummary(ex: MetricsExport, s: MetricsSummary = summarize(ex)): string {
  const e = ex.env;
  const ww = s.wheel;
  const stages = Object.entries(s.stagesP95)
    .filter(([, v]) => v >= 0.05)
    .map(([k, v]) => `${k} ${f2(v)}`)
    .join(', ');
  const lines = [
    `glyphpad metrics v${ex.version} · ${f1(s.durationS)} s · ${ex.recordedAt}`,
    `env: ${e.userAgent}`,
    `gpu: ${e.webglRenderer} (${e.webglVendor}) · DPR ${e.dpr} · canvas ${e.canvas.width}×${e.canvas.height} (${e.canvas.cssWidth}×${e.canvas.cssHeight} CSS) · ${Math.round(e.refreshHz)} Hz`,
    `doc: ${e.doc.key}, ${e.doc.lines.toLocaleString('en-US')} lines · font ${e.font.sizePx}px cell ${e.font.cellW}×${e.font.lineH} · overlay ${e.statsOverlay ? 'on' : 'off'}`,
    `display frames: ${s.ticks}, interval ms ${p(s.frameInterval)} · long ${s.longFrames}, dropped ${s.droppedFrames}`,
    `editor frames: ${s.editorFrames}, CPU ms ${p(s.cpu, f2)}`,
    `stages p95 ms: ${stages || 'all < 0.05'}`,
    `uploads: mean ${Math.round(s.uploadBytesPerFrame.mean)} B/frame, max ${Math.round(s.uploadBytesPerFrame.max)} B · rows laid out ${f2(s.rowsLaidOutPerFrame)}/frame`,
    `wheel: ${ww.events} events in ${ww.gestures} gestures, ${Math.round(ww.ratePerSec)}/s while active, per frame mean ${f1(ww.perFrame.mean)} max ${ww.perFrame.max} · modes ${JSON.stringify(ww.deltaModes)} · |dy| ${p(ww.absDeltaY)} · fractional ${Math.round(ww.fractionalShare * 100)}% · momentum tails ${ww.momentumGestures} (${ww.momentumEvents} events, inferred)`,
    `long animation frames: ${s.longAnimationFrames}`,
    ...passLines(ex, s),
    'worst frames (tick, t s, interval ms, editor CPU ms, upload B, wheel events, scroll Δ CSS px, LoAF ms, forced layout ms):',
  ];
  for (const w of s.worst) {
    lines.push(`  #${w.tick} ${(w.t / 1000).toFixed(2)} ${f1(w.dt)} ${f2(w.cpuMs)} ${w.uploadBytes} ${w.wheelEvents} ${f1(w.scrollDelta)} ${f1(w.loafMs)} ${f1(w.forcedLayoutMs)}`);
  }
  return lines.join('\n');
}
