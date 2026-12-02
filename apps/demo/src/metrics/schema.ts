// Metrics export format (documented in apps/demo/METRICS.md). Additive changes keep `version`;
// renaming, removing or changing the meaning of a field bumps it.

export const METRICS_SCHEMA = 'glyphpad-demo-metrics';
export const METRICS_VERSION = 1;

export interface MetricsExport {
  schema: typeof METRICS_SCHEMA;
  version: number;
  /** ISO 8601 wall-clock time when recording started. */
  recordedAt: string;
  durationMs: number;
  env: MetricsEnv;
  /** Names for `EditorFrame.stages` (plan §3.1 stages 0–8). */
  stageNames: string[];
  /** Names for `EditorFrame.counters` (benchmark plan §4.6 per-frame counters). */
  counterNames: string[];
  ticks: Tick[];
  frames: EditorFrame[];
  wheel: WheelRecord[];
  longAnimationFrames: LongAnimationFrame[];
}

export interface MetricsEnv {
  userAgent: string;
  platform: string;
  webglVendor: string;
  /** UNMASKED_RENDERER_WEBGL when WEBGL_debug_renderer_info is available, else RENDERER. */
  webglRenderer: string;
  webglVersion: string;
  dpr: number;
  /** Estimated from the median rAF interval of the session. */
  refreshHz: number;
  screen: { width: number; height: number };
  viewport: { width: number; height: number };
  /** Backing store in device px and the element size in CSS px. */
  canvas: { width: number; height: number; cssWidth: number; cssHeight: number };
  font: { family: string; sizePx: number; cellW: number; lineH: number };
  doc: { key: string; lines: number; chars: number };
  statsOverlay: boolean;
  prefersReducedMotion: boolean;
  url: string;
  /** Demo effects when recording stopped: motion blur strength, or null when off. Absent before GPU passes. */
  effects?: { motionBlur: number | null };
}

/** One requestAnimationFrame callback of the recorder (one display frame). */
export interface Tick {
  /** rAF timestamp, ms since recording started. */
  t: number;
  /** Interval since the previous tick, ms (0 for the first). */
  dt: number;
  /** Editor frames that ran in this display frame. */
  editorFrames: number;
  /** Wheel events dispatched since the previous tick. */
  wheelEvents: number;
}

/** One editor frame (`EditorView._runFrame`), read from `view.stats`. */
export interface EditorFrame {
  /** Index into `ticks` of the display frame it ran in. */
  tick: number;
  /** Editor main-thread CPU for the frame, ms. */
  cpuMs: number;
  /** Per-stage CPU ms, in `stageNames` order. */
  stages: number[];
  /** Per-frame counters, in `counterNames` order (the first 7 are upload bytes). */
  counters: number[];
  /** Scroll position after the frame, CSS px. */
  scrollTop: number;
  scrollLeft: number;
}

export interface WheelRecord {
  /** Event timeStamp, ms since recording started. */
  t: number;
  /** Index into `ticks` of the next display frame after the event. */
  tick: number;
  deltaX: number;
  deltaY: number;
  deltaZ: number;
  /** 0 pixel, 1 line, 2 page. */
  deltaMode: number;
  /** Legacy wheelDeltaX/Y (Chrome, Safari), raw; null when absent. */
  wheelDeltaX: number | null;
  wheelDeltaY: number | null;
  shiftKey: boolean;
  ctrlKey: boolean;
  cancelable: boolean;
  /** Whether the editor called preventDefault (it scrolled), read after the editor's handler. */
  defaultPrevented: boolean;
}

/** A Long Animation Frames API entry (Chrome 123+), times in ms since recording started. */
export interface LongAnimationFrame {
  start: number;
  duration: number;
  blockingDuration: number;
  renderStart: number;
  styleAndLayoutStart: number;
  scripts: { invoker: string; sourceURL: string; duration: number; forcedStyleAndLayoutDuration: number }[];
}
