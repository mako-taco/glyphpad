import { COUNTER_COUNT, COUNTER_NAMES, FrameStats, STAGE_COUNT, STAGE_NAMES, type EditorView } from '../../../../packages/core/src/index.js';
import { type EditorFrame, type LongAnimationFrame, METRICS_SCHEMA, METRICS_VERSION, type MetricsEnv, type MetricsExport, type Tick, type WheelRecord } from './schema.js';

// Session recorder for the demo: one rAF callback per display frame (ticks), the editor frames read
// back from `view.stats` after each tick, every wheel event, and Long Animation Frames entries.
// While recording, the recorder's own rAF keeps the page producing frames at the display rate; it
// reads only the stats ring, so the editor's frames are unchanged.

/** Recording stops by itself after this long. */
export const MAX_RECORD_MS = 5 * 60_000;

export interface RecorderContext {
  view(): EditorView | null;
  docKey(): string;
  statsOverlay(): boolean;
  /** Motion blur strength, or null when off. */
  motionBlur(): number | null;
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

interface LoafEntry extends PerformanceEntry {
  blockingDuration: number;
  renderStart: number;
  styleAndLayoutStart: number;
  scripts: { invoker: string; sourceURL: string; duration: number; forcedStyleAndLayoutDuration: number }[];
}

export class MetricsRecorder {
  recording = false;
  onStop: ((ex: MetricsExport) => void) | null = null;
  private _t0 = 0;
  private _startedAt = '';
  private _ticks: Tick[] = [];
  private _frames: EditorFrame[] = [];
  private _wheel: WheelRecord[] = [];
  private _loafs: LongAnimationFrame[] = [];
  private _wheelSinceTick = 0;
  private _view: EditorView | null = null;
  private _seen = 0;
  private _raf = 0;
  private _observer: PerformanceObserver | null = null;
  private readonly _channel = new MessageChannel();

  constructor(private readonly _ctx: RecorderContext) {
    this._channel.port1.addEventListener('message', (e: MessageEvent<number>) => this._collect(e.data));
    this._channel.port1.start();
    // Bubble phase on window: runs after the editor's handler, so defaultPrevented is its decision.
    addEventListener('wheel', (e) => this._onWheel(e), { passive: true });
  }

  get elapsedMs(): number {
    return this.recording ? performance.now() - this._t0 : 0;
  }

  start(): void {
    if (this.recording) return;
    this.recording = true;
    this._t0 = performance.now();
    this._startedAt = new Date().toISOString();
    this._ticks = [];
    this._frames = [];
    this._wheel = [];
    this._loafs = [];
    this._wheelSinceTick = 0;
    this._view = null;
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) {
      this._observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as LoafEntry[]) this._onLoaf(entry);
      });
      this._observer.observe({ type: 'long-animation-frame', buffered: false });
    }
    this._raf = requestAnimationFrame((t) => this._tick(t));
  }

  stop(): MetricsExport | null {
    if (!this.recording) return null;
    this.recording = false;
    cancelAnimationFrame(this._raf);
    this._observer?.disconnect();
    this._observer = null;
    this._collect(this._ticks.length - 1);
    const ex: MetricsExport = {
      schema: METRICS_SCHEMA,
      version: METRICS_VERSION,
      recordedAt: this._startedAt,
      durationMs: r3(performance.now() - this._t0),
      env: this._env(),
      stageNames: STAGE_NAMES.slice(),
      counterNames: COUNTER_NAMES.slice(),
      ticks: this._ticks,
      frames: this._frames,
      wheel: this._wheel,
      longAnimationFrames: this._loafs,
    };
    this.onStop?.(ex);
    return ex;
  }

  private _tick(now: number): void {
    if (!this.recording) return;
    const t = now - this._t0;
    const prev = this._ticks[this._ticks.length - 1];
    this._ticks.push({ t: r3(t), dt: prev ? r3(t - prev.t) : 0, editorFrames: 0, wheelEvents: this._wheelSinceTick });
    this._wheelSinceTick = 0;
    // The editor's frame runs in a later rAF callback of the same display frame; read it after.
    this._channel.port2.postMessage(this._ticks.length - 1);
    if (t >= MAX_RECORD_MS) {
      this.stop();
      return;
    }
    this._raf = requestAnimationFrame((n) => this._tick(n));
  }

  /** Reads editor frames recorded since the last call and assigns them to display frame `tick`. */
  private _collect(tick: number): void {
    const view = this._ctx.view();
    if (!view || tick < 0) return;
    const st = view.stats;
    if (view !== this._view) {
      // A new view (remounted for a font size change) starts with fresh stats.
      this._view = view;
      this._seen = this._frames.length === 0 ? st.frames : 0;
    }
    const from = Math.max(this._seen, st.frames - FrameStats.FRAMES);
    for (let f = from; f < st.frames; f++) {
      const at = f % FrameStats.FRAMES;
      const stages: number[] = [];
      for (let s = 0; s < STAGE_COUNT; s++) stages.push(r3(st.stages[at * STAGE_COUNT + s]!));
      const counters: number[] = [];
      for (let c = 0; c < COUNTER_COUNT; c++) counters.push(r3(st.counterRing[at * COUNTER_COUNT + c]!));
      this._frames.push({ tick, cpuMs: r3(st.total[at]!), stages, counters, scrollTop: r3(view.scrollTop), scrollLeft: r3(view.scrollLeft) });
      const tk = this._ticks[tick];
      if (tk) tk.editorFrames++;
    }
    this._seen = st.frames;
  }

  private _onWheel(e: WheelEvent): void {
    if (!this.recording) return;
    const legacy = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
    this._wheel.push({
      t: r3(e.timeStamp - this._t0),
      tick: this._ticks.length,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaZ: e.deltaZ,
      deltaMode: e.deltaMode,
      wheelDeltaX: typeof legacy.wheelDeltaX === 'number' ? legacy.wheelDeltaX : null,
      wheelDeltaY: typeof legacy.wheelDeltaY === 'number' ? legacy.wheelDeltaY : null,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      cancelable: e.cancelable,
      defaultPrevented: e.defaultPrevented,
    });
    this._wheelSinceTick++;
  }

  private _onLoaf(e: LoafEntry): void {
    if (e.startTime < this._t0) return;
    const rel = (x: number): number => (x > 0 ? r3(x - this._t0) : 0);
    this._loafs.push({
      start: rel(e.startTime),
      duration: r3(e.duration),
      blockingDuration: r3(e.blockingDuration),
      renderStart: rel(e.renderStart),
      styleAndLayoutStart: rel(e.styleAndLayoutStart),
      scripts: (e.scripts ?? []).map((s) => ({
        invoker: s.invoker,
        sourceURL: s.sourceURL,
        duration: r3(s.duration),
        forcedStyleAndLayoutDuration: r3(s.forcedStyleAndLayoutDuration),
      })),
    });
  }

  private _env(): MetricsEnv {
    const view = this._ctx.view();
    const intervals = this._ticks
      .slice(1)
      .map((t) => t.dt)
      .sort((a, b) => a - b);
    const median = intervals.length ? intervals[intervals.length >> 1]! : 1000 / 60;
    let vendor = '';
    let renderer = '';
    let version = '';
    const gl = view?.device.gl ?? null;
    if (gl === null) renderer = 'canvas2d';
    else {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      vendor = String(gl.getParameter(info ? info.UNMASKED_VENDOR_WEBGL : gl.VENDOR));
      renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      version = String(gl.getParameter(gl.VERSION));
    }
    const m = view?.metrics;
    const doc = view?.state.doc;
    return {
      userAgent: navigator.userAgent,
      platform: (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform,
      webglVendor: vendor,
      webglRenderer: renderer,
      webglVersion: version,
      dpr: devicePixelRatio,
      refreshHz: r3(1000 / median),
      screen: { width: screen.width, height: screen.height },
      viewport: { width: innerWidth, height: innerHeight },
      canvas: { width: view?.canvas.width ?? 0, height: view?.canvas.height ?? 0, cssWidth: view?.canvas.clientWidth ?? 0, cssHeight: view?.canvas.clientHeight ?? 0 },
      font: { family: m?.family ?? '', sizePx: m?.sizePx ?? 0, cellW: m?.cellW ?? 0, lineH: m?.lineH ?? 0 },
      doc: { key: this._ctx.docKey(), lines: doc?.lineCount ?? 0, chars: doc?.length ?? 0 },
      statsOverlay: this._ctx.statsOverlay(),
      prefersReducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      url: location.href,
      effects: { motionBlur: this._ctx.motionBlur() },
    };
  }
}
