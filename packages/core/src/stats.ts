import { COUNTER_NAMES, type Extension, FRAME_BUDGET_MS, FrameStats, STAGE_COUNT, STAGE_NAMES, statsOverlayView } from './index.js';

// glyphpad/stats: the stats overlay (plan §3.1 instrumentation): per-stage timings of the last 240 frames as stacked
// bars, with p50/p95 and the last frame's counters. It redraws on its own timer, outside the frame
// loop, so turning it on doesn't change what frames allocate.

const COLORS = ['#8dd3c7', '#ffffb3', '#bebada', '#fb8072', '#80b1d3', '#fdb462', '#b3de69', '#fccde5', '#d9d9d9'];
const W = 320;
const CHART_H = 80;
const COUNTERS_Y = CHART_H + 66;
const H = COUNTERS_Y + Math.ceil(COUNTER_NAMES.length / 2) * 11;

class StatsOverlay {
  private readonly _canvas: HTMLCanvasElement;
  private readonly _timer: ReturnType<typeof setInterval>;

  constructor(
    parent: HTMLElement,
    private readonly _stats: FrameStats,
  ) {
    const c = document.createElement('canvas');
    const dpr = globalThis.devicePixelRatio || 1;
    c.width = W * dpr;
    c.height = H * dpr;
    c.style.cssText = `position:absolute;top:4px;right:16px;width:${W}px;height:${H}px;pointer-events:none;z-index:2`;
    parent.appendChild(c);
    this._canvas = c;
    this._timer = setInterval(() => this._draw(), 250);
    this._draw();
  }

  private _draw(): void {
    const s = this._stats;
    const ctx = this._canvas.getContext('2d');
    if (!ctx) return;
    const dpr = this._canvas.width / W;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = 'rgba(20,20,20,0.85)';
    ctx.fillRect(0, 0, W, H);
    const n = s.recorded;
    const scale = CHART_H / (FRAME_BUDGET_MS * 2);
    ctx.strokeStyle = '#f55';
    ctx.beginPath();
    ctx.moveTo(0, CHART_H - FRAME_BUDGET_MS * scale + 0.5);
    ctx.lineTo(W, CHART_H - FRAME_BUDGET_MS * scale + 0.5);
    ctx.stroke();
    const bw = W / FrameStats.FRAMES;
    for (let i = 0; i < n; i++) {
      const f = (s.frames - n + i) % FrameStats.FRAMES;
      let y = CHART_H;
      for (let st = 0; st < STAGE_COUNT; st++) {
        const h = s.stages[f * STAGE_COUNT + st]! * scale;
        ctx.fillStyle = COLORS[st]!;
        ctx.fillRect(i * bw, y - h, Math.max(1, bw), h);
        y -= h;
      }
    }
    ctx.font = '10px monospace';
    ctx.fillStyle = '#eee';
    ctx.fillText(`frame p50 ${s.percentile(50).toFixed(2)} p95 ${s.percentile(95).toFixed(2)} ms  over ${s.overBudget}`, 4, CHART_H + 12);
    for (let st = 0; st < STAGE_COUNT; st++) {
      ctx.fillStyle = COLORS[st]!;
      ctx.fillText(`${STAGE_NAMES[st]} ${s.percentile(95, st).toFixed(2)}`, 4 + (st % 3) * 104, CHART_H + 26 + Math.floor(st / 3) * 12);
    }
    ctx.fillStyle = '#ccc';
    const last = s.frames > 0 ? ((s.frames - 1) % FrameStats.FRAMES) * COUNTER_NAMES.length : 0;
    for (let i = 0; i < COUNTER_NAMES.length; i++) {
      const v = s.counterRing[last + i]!;
      ctx.fillText(`${COUNTER_NAMES[i]} ${Math.round(v * 100) / 100}`, 4 + (i % 2) * 160, COUNTERS_Y + Math.floor(i / 2) * 11);
    }
  }

  destroy(): void {
    clearInterval(this._timer);
    this._canvas.remove();
  }
}

const factory = (parent: HTMLElement, stats: FrameStats): { destroy(): void } => new StatsOverlay(parent, stats);

/** Lets `statsOverlay: true` and `view.setStatsOverlay(true)` show the overlay. */
export function statsOverlay(): Extension {
  return statsOverlayView.of(factory);
}
