// Frame statistics (plan §3.1 instrumentation; benchmark plan §4.6 counters): per-stage CPU timings
// for the last FRAMES frames in a Float32Array ring, and a fixed Float64Array of per-frame work
// counters next to them. Counters are incremented in preallocated slots, so they stay in production
// builds (MEM-2); everything else in the benchmark hooks is __BENCH__-only.

import type { PassStat } from '../render/graph.js';
import { benchState } from './bench-state.js';
import { frameClock } from './clock.js';

export const STAGE_SAMPLE = 0;
export const STAGE_DRAIN = 1;
export const STAGE_UPDATE = 2;
export const STAGE_LAYOUT = 3;
export const STAGE_BUILD = 4;
export const STAGE_RASTER = 5;
export const STAGE_UPLOAD = 6;
export const STAGE_DRAW = 7;
export const STAGE_DOM = 8;
export const STAGE_COUNT = 9;
export const STAGE_NAMES: readonly string[] = ['sample', 'drain', 'update', 'layout', 'build', 'raster', 'upload', 'draw', 'dom'];

export const C_UPLOAD_CELL = 0;
export const C_UPLOAD_GLYPH = 1;
export const C_UPLOAD_FG = 2;
export const C_UPLOAD_ROWS = 3;
export const C_UPLOAD_RECTS = 4;
export const C_UPLOAD_ATLAS = 5;
export const C_UPLOAD_GLYPH_TABLE = 6;
export const C_DRAW_CALLS = 7;
export const C_PROGRAM_SWITCHES = 8;
export const C_TARGETS_ALIVE = 9;
export const C_DIRTY_ROWS = 10;
export const C_ROWS_LAID_OUT = 11;
export const C_INSTANCES = 12;
export const C_GLYPHS_RASTERIZED = 13;
export const C_TRANSACTIONS = 14;
export const C_IDLE_SLICES = 15;
export const C_MAX_SLICE_MS = 16;
export const C_PASSES = 17;
export const C_ACTIVE_HOLDS = 18;
export const C_GPU_PASS_US = 19;
export const COUNTER_COUNT = 20;
export const COUNTER_NAMES: readonly string[] = [
  'uploadBytes.cell',
  'uploadBytes.glyph',
  'uploadBytes.fg',
  'uploadBytes.rows',
  'uploadBytes.rects',
  'uploadBytes.atlas',
  'uploadBytes.glyphTable',
  'drawCalls',
  'programSwitches',
  'targetsAlive',
  'dirtyRows',
  'rowsLaidOut',
  'instances',
  'glyphsRasterized',
  'transactionsCoalesced',
  'idleSlices',
  'maxSliceMs',
  'passes',
  'activeHolds',
  'gpuPassUs',
];

/** Steady-state CPU budget per frame (plan §3.1, D16). */
export const FRAME_BUDGET_MS = 4;
/** Worst-case CPU budget per frame. */
export const FRAME_WORST_MS = 8;

export class FrameStats {
  static readonly FRAMES = 240;
  /** Stage timings in ms: frame f (ring index) at [f * STAGE_COUNT + stage]. */
  readonly stages = new Float32Array(FrameStats.FRAMES * STAGE_COUNT);
  /** Total CPU ms per frame (ring). */
  readonly total = new Float32Array(FrameStats.FRAMES);
  /** Counters per frame (ring): frame f at [f * COUNTER_COUNT + counter]. */
  readonly counterRing = new Float64Array(FrameStats.FRAMES * COUNTER_COUNT);
  /** Counters of the frame in progress (or the last frame, between frames). */
  readonly counters = new Float64Array(COUNTER_COUNT);
  /** Sums over every frame since creation or `reset()`. */
  readonly totals = new Float64Array(COUNTER_COUNT);
  /** Frames recorded since creation or `reset()`. */
  frames = 0;
  /** Frames whose total exceeded the budget. */
  overBudget = 0;
  budgetMs = FRAME_BUDGET_MS;
  /** Frame holds by id and count (plan §7.5.4), kept by the view. */
  readonly holds = new Map<string, number>();
  /** The view's frame graph while it has plugin passes. */
  _graph: { stats(): readonly PassStat[]; readonly gpuBytes: number } | null = null;
  /** Ring index of the frame in progress. */
  private _at = 0;
  // Clock readings stay inside FrameStats: a double passed to a call that isn't inlined is boxed,
  // which would allocate on every frame (MEM-2).
  private _t0 = 0;
  private _t = 0;

  /** @hot Starts a frame: clears the current counters and timings and starts the clock. */
  begin(): void {
    if (!__BENCH__ || benchState.clock) this._t0 = this._t = frameClock();
    this._at = this.frames % FrameStats.FRAMES;
    this.counters.fill(0);
    const base = this._at * STAGE_COUNT;
    for (let s = 0; s < STAGE_COUNT; s++) this.stages[base + s] = 0;
  }

  /** @hot Charges the time since the previous mark (or `begin`) to `stage`. */
  mark(stage: number): void {
    if (__BENCH__ && !benchState.clock) return;
    const now = frameClock();
    const i = this._at * STAGE_COUNT + stage;
    this.stages[i] = this.stages[i]! + (now - this._t);
    this._t = now;
  }

  /** Adds `ms` to a stage of the frame in progress. */
  stage(stage: number, ms: number): void {
    this.stages[this._at * STAGE_COUNT + stage] = this.stages[this._at * STAGE_COUNT + stage]! + ms;
  }

  /** @hot Ends the frame (total from `begin`, or `totalMs`); returns true when it went over budget. */
  end(totalMs = -1): boolean {
    if (totalMs < 0) totalMs = __BENCH__ && !benchState.clock ? 0 : frameClock() - this._t0;
    this.total[this._at] = totalMs;
    const base = this._at * COUNTER_COUNT;
    for (let c = 0; c < COUNTER_COUNT; c++) {
      const v = this.counters[c]!;
      this.counterRing[base + c] = v;
      this.totals[c] = this.totals[c]! + v;
    }
    this.frames++;
    const over = totalMs > this.budgetMs;
    if (over) this.overBudget++;
    return over;
  }

  /** Clears history and totals. */
  reset(): void {
    this.frames = 0;
    this.overBudget = 0;
    this.totals.fill(0);
    this.total.fill(0);
    this.stages.fill(0);
    this.counterRing.fill(0);
  }

  /** @cold Ids holding frames (§7.5.4): an editor that never goes idle shows who keeps it busy. */
  get activeHolds(): readonly string[] {
    return [...this.holds.keys()];
  }

  /** @cold Per-pass CPU time, state and errors (§7.5.6). */
  get passes(): readonly PassStat[] {
    return this._graph?.stats() ?? [];
  }

  /** Bytes of offscreen render targets held for plugin passes (§7.5.5). */
  get gpuMemory(): number {
    return this._graph?.gpuBytes ?? 0;
  }

  /** Number of frames held in the ring. */
  get recorded(): number {
    return Math.min(this.frames, FrameStats.FRAMES);
  }

  /** @cold Percentile `p` (0–100) of total frame time, or of one stage, over the recorded frames. */
  percentile(p: number, stage = -1): number {
    const n = this.recorded;
    if (n === 0) return 0;
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = stage < 0 ? this.total[i]! : this.stages[i * STAGE_COUNT + stage]!;
    v.sort();
    return v[Math.min(n - 1, Math.floor((p / 100) * n))]!;
  }

  /** @cold A JSON-friendly summary (p50/p95/max per stage and totals of counters). */
  summary(): { frames: number; overBudget: number; total: Pct; stages: Record<string, Pct>; totals: Record<string, number> } {
    const pct = (stage: number): Pct => ({ p50: this.percentile(50, stage), p95: this.percentile(95, stage), max: this.percentile(100, stage) });
    const stages: Record<string, Pct> = {};
    for (let s = 0; s < STAGE_COUNT; s++) stages[STAGE_NAMES[s]!] = pct(s);
    const totals: Record<string, number> = {};
    for (let c = 0; c < COUNTER_COUNT; c++) totals[COUNTER_NAMES[c]!] = this.totals[c]!;
    return { frames: this.frames, overBudget: this.overBudget, total: pct(-1), stages, totals };
  }
}

export interface Pct {
  p50: number;
  p95: number;
  max: number;
}
