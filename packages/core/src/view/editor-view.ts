import { benchState } from '../frame/bench-state.js';
import { DIRTY_ALL, DIRTY_SCROLLBARS, DIRTY_SIZE, DIRTY_VIEWPORT, type DirtySet, DoubleDirtySet } from '../frame/dirty.js';
import { type FrameBudgetGroup, type FrameClient, FrameScheduler, type IdleTask } from '../frame/scheduler.js';
import {
  C_DIRTY_ROWS,
  C_GLYPHS_RASTERIZED,
  C_IDLE_SLICES,
  C_INSTANCES,
  C_MAX_SLICE_MS,
  C_ROWS_LAID_OUT,
  C_TARGETS_ALIVE,
  C_TRANSACTIONS,
  C_UPLOAD_ATLAS,
  C_UPLOAD_GLYPH_TABLE,
  FrameStats,
  STAGE_BUILD,
  STAGE_DOM,
  STAGE_DRAIN,
  STAGE_DRAW,
  STAGE_LAYOUT,
  STAGE_NAMES,
  STAGE_RASTER,
  STAGE_SAMPLE,
  STAGE_UPDATE,
  STAGE_UPLOAD,
} from '../frame/stats.js';
import { cellColumnAt, INFO_INVISIBLE, INFO_MULTI, LineCells, lineColumns, NO_LIMIT, posAtCellColumn, scanEnd, scanLine } from '../layout/grid.js';
import { LONG_LINE, LongLineCache, resume } from '../layout/long-lines.js';
import { ROW_DIRTY, ROW_LONG, ROW_TEXEL_DIRTY } from '../layout/row-table.js';
import { GpuDevice, type GpuDeviceOptions } from '../render/device.js';
import { InstanceStreams, STREAM_CELL, STREAM_FG, STREAM_GLYPH } from '../render/instances.js';
import { RECT_FLOATS, Surface } from '../render/surface.js';
import { ChunkedLineTable, type LineColumn } from '../soa/line-table.js';
import { EditorState, Transaction, type TransactionSpec } from '../state/transaction.js';
import type { TextBuffer } from '../text/piece-tree.js';
import { type FontOptions, type GridMetrics, measureFont } from './metrics.js';
import { easeOut, isNotchedWheel, normalizeWheel, scrollForThumb, thumb, thumbGeometry } from './scroll.js';
import { StatsOverlay } from './stats-overlay.js';
import { lightTheme, type ResolvedTheme, resolveTheme, type Theme } from './theme.js';

// EditorView (plan §3.1, §5, §7, §9.5, §9.6): the frame loop and grid renderer for one editor.
//
// Event clock: `dispatch` applies a transaction, records its changes in the front dirty set and
// requests a frame; wheel and scrollbar drags only accumulate. Frame clock (one rAF per page through
// FrameScheduler): stages 0–8 run on one consistent snapshot. Idle clock: the maximum line width is
// computed in time slices.
//
// Frames allocate nothing in steady state (MEM-2): the hot methods below are tagged @hot and only
// touch preallocated typed arrays; first-sight work (new glyphs, growth) is the exception.

export interface ScrollbarOptions {
  /** Track thickness in CSS px. Default 12. */
  size?: number;
  /** Minimum thumb length in CSS px. Default 24. */
  minThumb?: number;
}

export interface WheelOptions {
  /** Smooth scrolling for notched wheels. Default true; off when the user prefers reduced motion. */
  smooth?: boolean;
}

export interface EditorViewConfig {
  /** Element the editor is appended to. Its size is the editor's size. */
  parent?: HTMLElement;
  state?: EditorState;
  /** Shorthand for `state: EditorState.create({ doc })`. */
  doc?: string;
  /** A shared GpuDevice (opt-in, §7.6.2). Without it the editor gets a private Device. */
  gpu?: GpuDevice;
  /** Options for the private Device. */
  gpuOptions?: GpuDeviceOptions;
  font?: FontOptions;
  theme?: Partial<Theme>;
  scrollbars?: ScrollbarOptions;
  wheel?: WheelOptions;
  /** Rows laid out above and below the viewport. Default 4. */
  overscan?: number;
  /** Text padding on the left, CSS px. Default 4. */
  paddingLeft?: number;
  /** Show the stats overlay (development aid). */
  statsOverlay?: boolean;
}

export type ViewEvent = 'scroll' | 'budgetexceeded';
export type ViewListener = (view: EditorView) => void;

const INF = NO_LIMIT;
const WIDTH_UNKNOWN = 0xffffffff;
const H_BLOCK = 1024;
const H_EXTRA = 2048;
const RASTER_CAP = 512;
const RASTER_MS = 1;
const SMOOTH_MS = 120;
const FRAME_MS = 1000 / 60;
const GESTURE_MS = 150;
const AXIS_X = 1;
const AXIS_Y = 2;
const DRAG_V = 1;
const DRAG_H = 2;

export class EditorView implements FrameClient, IdleTask {
  readonly dom: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly stats = new FrameStats();
  readonly scheduler: FrameScheduler;
  readonly device: GpuDevice;
  readonly surface: Surface;
  state: EditorState;
  metrics: GridMetrics;

  _needsFrame = false;
  _focused = false;
  _visible = true;
  readonly _budget: FrameBudgetGroup;

  private _theme: ResolvedTheme;
  private readonly _font: FontOptions;
  private readonly _ownsDevice: boolean;
  private readonly _overscan: number;
  private readonly _padCss: number;
  private readonly _sbCss: number;
  private readonly _minThumbCss: number;
  private _smoothWheel: boolean;
  private _cssW = 0;
  private _cssH = 0;

  /** Scroll position in device px (float64 over the whole document, D10). */
  private _top = 0;
  private _left = 0;
  private _viewTopLine = -1;
  private _viewLeftCol = -1;
  private _viewFracX = -1;
  private _viewFracY = -1;
  private _scrolled = false;

  // Continuous input, accumulated by handlers and sampled in stage 0.
  private _wheelX = 0;
  private _wheelY = 0;
  private _wheelSmoothX = 0;
  private _wheelSmoothY = 0;
  private _wheelPending = false;
  private _gestureAxis = 0;
  /** The current wheel gesture had a trackpad-like event: it scrolls 1:1, never smoothed. */
  private _gesturePrecise = false;
  private _lastWheel = -1e9;
  private _lastSample = -1e9;
  private _animating = false;
  private _animStart = 0;
  private _fromTop = 0;
  private _fromLeft = 0;
  private _toTop = 0;
  private _toLeft = 0;
  private _drag = 0;
  private _dragGrab = 0;
  private _dragPos = 0;
  private _dragPending = false;

  private readonly _dirty = new DoubleDirtySet();
  private readonly _cells = new LineCells();
  private _dirtySlots = new Int32Array(256);
  private _dirtyStart = new Int32Array(257);
  private readonly _longLines = new LongLineCache();
  private _lineTable: ChunkedLineTable;
  private _widths: LineColumn<Uint32Array>;
  private _maxCols = 0;
  private _maxLine = -1;
  private _widthLine = 0;
  private _widthsChanged = false;
  private readonly _upload = new Float64Array(2);
  private readonly _listeners: { scroll: ViewListener[]; budgetexceeded: ViewListener[] } = { scroll: [], budgetexceeded: [] };
  private _overlay: StatsOverlay | null = null;
  private _destroyed = false;
  private readonly _cleanup: (() => void)[] = [];
  private _lastIdleSlices = 0;
  /** Change visitor, created once (MEM-2). */
  private readonly _markChanged = (_fromA: number, _toA: number, fromB: number, toB: number): void => this._markLinesChanged(fromB, toB);

  constructor(config: EditorViewConfig = {}) {
    this.state = config.state ?? EditorState.create({ doc: config.doc ?? '' });
    this.scheduler = FrameScheduler.of(globalThis.document);
    this._font = { ...config.font };
    this._theme = resolveTheme({ ...lightTheme, ...config.theme });
    this._overscan = config.overscan ?? 4;
    this._padCss = config.paddingLeft ?? 4;
    this._sbCss = config.scrollbars?.size ?? 12;
    this._minThumbCss = config.scrollbars?.minThumb ?? 24;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    this._smoothWheel = (config.wheel?.smooth ?? true) && !reduced;

    const dom = document.createElement('div');
    dom.className = 'glyphpad';
    dom.style.cssText = 'position:relative;overflow:hidden;width:100%;height:100%;overscroll-behavior:contain;touch-action:none';
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block';
    dom.appendChild(canvas);
    this.dom = dom;
    this.canvas = canvas;
    const host = config.parent ?? document.body;
    host.appendChild(dom);

    const dpr = globalThis.devicePixelRatio || 1;
    this.metrics = measureFont(this._font, dpr, dom);
    this._ownsDevice = config.gpu === undefined;
    this.device = config.gpu ?? GpuDevice._private(canvas, config.gpuOptions);
    this._budget = this.device;
    this.surface = new Surface(this.device, canvas, this.metrics, this.stats.counters);
    this.surface.background = this._theme.background;
    this.surface.gamma = this._theme.gamma;
    this.surface.onRestored = () => {
      this._dirty.front.flags |= DIRTY_ALL | DIRTY_SIZE | DIRTY_SCROLLBARS;
      this.scheduler.request(this);
    };
    const doc = this.state.doc;
    this._lineTable = new ChunkedLineTable(doc.lineCount);
    this._widths = this._lineTable.defineColumn('widthCols', Uint32Array, WIDTH_UNKNOWN);
    if (!config.parent) dom.remove();

    this._addScrollbarLayer();
    this._listen(dom, 'wheel', (e) => this._onWheel(e as WheelEvent), { passive: false });
    this._listen(dom, 'focusin', () => (this._focused = true));
    this._listen(dom, 'focusout', () => (this._focused = false));
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this._markSize());
      ro.observe(dom);
      this._cleanup.push(() => ro.disconnect());
    }
    if (typeof IntersectionObserver !== 'undefined') {
      const io = new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        if (!e) return;
        this._visible = e.isIntersecting;
        if (this._visible && this._needsFrame) this.scheduler.request(this);
      });
      io.observe(dom);
      this._cleanup.push(() => io.disconnect());
    }
    this._watchDpr();
    if (globalThis.document?.fonts) {
      const fontString = `${this.metrics.sizeCss}px ${this.metrics.family}`;
      document.fonts.load(fontString).then(
        () => this._remeasure(),
        () => undefined,
      );
    }

    this._warmUp();
    this.scheduler.register(this);
    this._dirty.front.flags |= DIRTY_ALL | DIRTY_SIZE | DIRTY_SCROLLBARS;
    this.scheduler.request(this);
    this.scheduler.requestIdle(this);
    if (config.statsOverlay) this.setStatsOverlay(true);
  }

  // --- Public API ------------------------------------------------------------------------------

  /** Applies a transaction (or a spec, which becomes one) and schedules a frame. */
  dispatch(tr: Transaction | TransactionSpec): void {
    this.update(tr instanceof Transaction ? tr : this.state.update(tr));
  }

  /** @hot Event clock: takes the new state; rendering happens on the next frame. */
  update(tr: Transaction): void {
    const before = this.state.doc;
    this.state = tr.state;
    const d = this._dirty.front;
    d.transactions++;
    if (tr.docChanged) d.addChange(tr.changes, before);
    this.scheduler.request(this);
  }

  /** Replaces the state (a new document): everything is laid out again. */
  setState(state: EditorState): void {
    this.state = state;
    this._lineTable = new ChunkedLineTable(state.doc.lineCount);
    this._widths = this._lineTable.defineColumn('widthCols', Uint32Array, WIDTH_UNKNOWN);
    this._maxCols = 0;
    this._maxLine = -1;
    this._widthLine = 0;
    const d = this._dirty.front;
    d.clear();
    d.flags |= DIRTY_ALL | DIRTY_SCROLLBARS | DIRTY_VIEWPORT;
    this.surface.rows.clear();
    this.surface.rows.releasedCount = 0;
    this.surface.rows.dropStorage();
    this.surface.streams.reset();
    this._top = 0;
    this._left = 0;
    this.scheduler.request(this);
    this.scheduler.requestIdle(this);
  }

  /** Vertical scroll position in CSS px. */
  get scrollTop(): number {
    return this._top / this.metrics.dpr;
  }

  /** Horizontal scroll position in CSS px. */
  get scrollLeft(): number {
    return this._left / this.metrics.dpr;
  }

  /** Largest scrollTop in CSS px. */
  get maxScrollTop(): number {
    return this._maxTop() / this.metrics.dpr;
  }

  /** Largest scrollLeft in CSS px (with the width computed so far). */
  get maxScrollLeft(): number {
    return this._maxLeft() / this.metrics.dpr;
  }

  /** The longest line in columns, as far as the idle width scan has got. */
  get contentColumns(): number {
    return this._maxCols;
  }

  /** Scrolls to a position in CSS px; applied on the next frame. */
  scrollTo(pos: { top?: number; left?: number }): void {
    const dpr = this.metrics.dpr;
    if (pos.top !== undefined) this._top = pos.top * dpr;
    if (pos.left !== undefined) this._left = pos.left * dpr;
    this._animating = false;
    this._dirty.front.flags |= DIRTY_VIEWPORT;
    this.scheduler.request(this);
  }

  /** Scrolls so `pos` is visible: `y` 'nearest' (default) or 'center', with `margin` CSS px. */
  scrollIntoView(pos: number, options: { y?: 'nearest' | 'center'; margin?: number } = {}): void {
    const m = this.metrics;
    const doc = this.state.doc;
    const line = doc.lineNumberAt(pos);
    const col = cellColumnAt(doc, doc.lineStart(line), pos, this.state.tabSize);
    const margin = (options.margin ?? 0) * m.dpr;
    const s = this.surface;
    const y = line * m.lineH;
    if (options.y === 'center') this._top = y - (s.textH - m.lineH) / 2;
    else if (y - margin < this._top) this._top = y - margin;
    else if (y + m.lineH + margin > this._top + s.textH) this._top = y + m.lineH + margin - s.textH;
    const x = col * m.cellW;
    if (x - margin < this._left) this._left = x - margin;
    else if (x + m.cellW + margin > this._left + s.textW) this._left = x + m.cellW + margin - s.textW;
    this._animating = false;
    this._dirty.front.flags |= DIRTY_VIEWPORT;
    this.scheduler.request(this);
  }

  /** Viewport coordinates (CSS px, relative to `dom`) of the cell at `pos`. Never touches the GPU. */
  coordsAtPos(pos: number): { left: number; top: number; bottom: number } {
    const m = this.metrics;
    const doc = this.state.doc;
    const line = doc.lineNumberAt(pos);
    const col = cellColumnAt(doc, doc.lineStart(line), pos, this.state.tabSize);
    const left = (this.surface.textX + col * m.cellW - this._left) / m.dpr;
    const top = (this.surface.textY + line * m.lineH - this._top) / m.dpr;
    return { left, top, bottom: top + m.lineH / m.dpr };
  }

  /** Document position at viewport coordinates (CSS px, relative to `dom`). */
  posAtCoords(coords: { x: number; y: number }): number {
    const m = this.metrics;
    const doc = this.state.doc;
    const yDev = coords.y * m.dpr - this.surface.textY + this._top;
    const line = Math.max(0, Math.min(doc.lineCount - 1, Math.floor(yDev / m.lineH)));
    const xDev = coords.x * m.dpr - this.surface.textX + this._left;
    const col = Math.max(0, Math.round(xDev / m.cellW));
    return posAtCellColumn(doc, line, col, this.state.tabSize);
  }

  /** Adds a listener; returns a function that removes it. */
  on(type: ViewEvent, fn: ViewListener): () => void {
    const list = this._listeners[type];
    list.push(fn);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  /** Asks for a frame (for example after changing something the view reads). */
  requestFrame(): void {
    this.scheduler.request(this);
  }

  /** Shows or hides the stats overlay (per-stage frame timings and counters). */
  setStatsOverlay(on: boolean): void {
    if (on && !this._overlay) this._overlay = new StatsOverlay(this.dom, this.stats);
    else if (!on && this._overlay) {
      this._overlay.destroy();
      this._overlay = null;
    }
  }

  /** Changes the theme colors. */
  setTheme(theme: Partial<Theme>): void {
    this._theme = resolveTheme({ ...lightTheme, ...theme });
    this.surface.background = this._theme.background;
    this.surface.gamma = this._theme.gamma;
    this._dirty.front.flags |= DIRTY_ALL | DIRTY_SCROLLBARS;
    this.scheduler.request(this);
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this.scheduler.unregister(this);
    for (const f of this._cleanup) f();
    this.setStatsOverlay(false);
    const device = this.device;
    this.surface.destroy();
    if (this._ownsDevice) device.destroy();
    this.dom.remove();
  }

  // --- Event clock: input accumulation ------------------------------------------------------------

  /** @cold */
  private _listen(target: EventTarget, type: string, fn: (e: Event) => void, options?: AddEventListenerOptions): void {
    target.addEventListener(type, fn, options);
    this._cleanup.push(() => target.removeEventListener(type, fn, options));
  }

  /** @cold */
  private _onWheel(e: WheelEvent): void {
    if (e.ctrlKey) return;
    if (this._wheel(e.deltaX, e.deltaY, e.deltaMode, e.shiftKey, e.timeStamp)) e.preventDefault();
  }

  /**
   * @hot Accumulates one wheel event (also the benchmark input-injection entry point). Returns false
   * when the editor can't scroll that way (at a document edge), so the event passes to the page.
   */
  _wheel(deltaX: number, deltaY: number, mode: number, shift: boolean, time: number): boolean {
    const m = this.metrics;
    let dx = normalizeWheel(deltaX, mode, m.dpr, m.lineH, this.surface.textW);
    let dy = normalizeWheel(deltaY, mode, m.dpr, m.lineH, this.surface.textH);
    if (shift && dx === 0) {
      dx = dy;
      dy = 0;
    }
    if (time - this._lastWheel > GESTURE_MS) {
      this._gestureAxis = 0;
      this._gesturePrecise = false;
    }
    this._lastWheel = time;
    if (!isNotchedWheel(deltaX, deltaY, mode)) this._gesturePrecise = true;
    if (this._gestureAxis === 0 && (dx !== 0 || dy !== 0)) this._gestureAxis = Math.abs(dx) > Math.abs(dy) ? AXIS_X : AXIS_Y;
    if (this._gestureAxis === AXIS_X) dy = 0;
    else dx = 0;
    const baseTop = (this._animating ? this._toTop : this._top) + this._wheelY + this._wheelSmoothY;
    const baseLeft = (this._animating ? this._toLeft : this._left) + this._wheelX + this._wheelSmoothX;
    const canY = (dy < 0 && baseTop > 0) || (dy > 0 && baseTop < this._maxTop());
    const canX = (dx < 0 && baseLeft > 0) || (dx > 0 && baseLeft < this._maxLeft());
    if (!canX && !canY) return false;
    if (this._smoothWheel && !this._gesturePrecise) {
      this._wheelSmoothX += dx;
      this._wheelSmoothY += dy;
    } else {
      this._wheelX += dx;
      this._wheelY += dy;
    }
    this._wheelPending = true;
    this.scheduler.request(this);
    return true;
  }

  /** @cold */
  private _addScrollbarLayer(): void {
    const mk = (axis: number): HTMLDivElement => {
      const el = document.createElement('div');
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText =
        axis === DRAG_V
          ? `position:absolute;top:0;right:0;bottom:${this._sbCss}px;width:${this._sbCss}px`
          : `position:absolute;left:0;bottom:0;right:${this._sbCss}px;height:${this._sbCss}px`;
      this._listen(el, 'pointerdown', (e) => this._onTrackDown(e as PointerEvent, axis, el));
      this._listen(el, 'pointermove', (e) => this._onTrackMove(e as PointerEvent, axis, el));
      this._listen(el, 'pointerup', (e) => this._onTrackUp(e as PointerEvent, el));
      this._listen(el, 'pointercancel', (e) => this._onTrackUp(e as PointerEvent, el));
      this.dom.appendChild(el);
      return el;
    };
    mk(DRAG_V);
    mk(DRAG_H);
  }

  /** @cold Thumb geometry for an axis in device px; writes `thumb`. */
  private _thumbFor(axis: number): number {
    const s = this.surface;
    const sb = Math.round(this._sbCss * this.metrics.dpr);
    const minThumb = this._minThumbCss * this.metrics.dpr;
    if (axis === DRAG_V) {
      const track = s.height - (this._maxLeft() > 0 ? sb : 0);
      thumbGeometry(track, s.textH, this._contentH(), this._top, minThumb);
      return track;
    }
    const track = s.width - (this._maxTop() > 0 ? sb : 0);
    thumbGeometry(track, s.textW, this._contentW(), this._left, minThumb);
    return track;
  }

  /** @cold */
  private _onTrackDown(e: PointerEvent, axis: number, el: HTMLElement): void {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = el.getBoundingClientRect();
    const at = (axis === DRAG_V ? e.clientY - rect.top : e.clientX - rect.left) * this.metrics.dpr;
    this._thumbFor(axis);
    if (thumb.size === 0) return;
    if (at >= thumb.pos && at < thumb.pos + thumb.size) {
      this._drag = axis;
      this._dragGrab = at - thumb.pos;
      this._dragPos = at;
      el.setPointerCapture(e.pointerId);
      this._dirty.front.flags |= DIRTY_SCROLLBARS;
      this.scheduler.request(this);
      return;
    }
    // Click on the track: page towards the click.
    const page = axis === DRAG_V ? this.surface.textH - this.metrics.lineH : this.surface.textW - this.metrics.cellW;
    const dir = at < thumb.pos ? -1 : 1;
    this._animating = false;
    if (axis === DRAG_V) this._top += dir * page;
    else this._left += dir * page;
    this._dirty.front.flags |= DIRTY_VIEWPORT;
    this.scheduler.request(this);
  }

  /** @cold */
  private _onTrackMove(e: PointerEvent, axis: number, el: HTMLElement): void {
    if (this._drag !== axis) return;
    const rect = el.getBoundingClientRect();
    this._scrollbarDrag(axis, (axis === DRAG_V ? e.clientY - rect.top : e.clientX - rect.left) * this.metrics.dpr);
  }

  /** @hot Accumulates a thumb drag position (device px along the track); sampled in stage 0. */
  _scrollbarDrag(axis: number, pos: number): void {
    this._drag = axis;
    this._dragPos = pos;
    this._dragPending = true;
    this.scheduler.request(this);
  }

  /** @cold */
  _scrollbarDragStart(axis: number, grab: number): void {
    this._drag = axis;
    this._dragGrab = grab;
  }

  /** @cold */
  private _onTrackUp(e: PointerEvent, el: HTMLElement): void {
    if (this._drag === 0) return;
    this._drag = 0;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    this._dirty.front.flags |= DIRTY_SCROLLBARS;
    this.scheduler.request(this);
  }

  /** @cold */
  _scrollbarDragEnd(): void {
    this._drag = 0;
    this._dirty.front.flags |= DIRTY_SCROLLBARS;
    this.scheduler.request(this);
  }

  /** @cold */
  private _markSize(): void {
    this._dirty.front.flags |= DIRTY_SIZE | DIRTY_SCROLLBARS | DIRTY_VIEWPORT;
    this.scheduler.request(this);
  }

  /** @cold */
  private _watchDpr(): void {
    if (typeof matchMedia !== 'function') return;
    let mq: MediaQueryList | null = null;
    const onChange = (): void => {
      mq?.removeEventListener('change', onChange);
      this._remeasure();
      mq = matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
      mq.addEventListener('change', onChange);
    };
    mq = matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
    mq.addEventListener('change', onChange);
    this._cleanup.push(() => mq?.removeEventListener('change', onChange));
  }

  /** @cold Re-measures the font (web font loaded, DPR change); switches atlas when metrics changed. */
  private _remeasure(): void {
    if (this._destroyed || !this.dom.isConnected) return;
    const dpr = globalThis.devicePixelRatio || 1;
    const next = measureFont(this._font, dpr, this.dom);
    const m = this.metrics;
    if (next.cellW === m.cellW && next.lineH === m.lineH && next.baseline === m.baseline && next.sizePx === m.sizePx && next.dpr === m.dpr) {
      // Same geometry, but the glyphs may have been rasterized with a fallback font before it loaded.
      this.surface.atlas.reset();
    } else {
      this._top = (this._top / m.lineH) * next.lineH;
      this._left = (this._left / m.cellW) * next.cellW;
      this.metrics = next;
      this.surface.setFont(next);
    }
    this._warmUp();
    this._dirty.front.flags |= DIRTY_ALL | DIRTY_SIZE | DIRTY_SCROLLBARS | DIRTY_VIEWPORT;
    this.scheduler.request(this);
  }

  /** @cold Printable ASCII is reserved at init and rasterized on the first frame (§6.2 warm-up). */
  private _warmUp(): void {
    const atlas = this.surface.atlas;
    for (let c = 33; c < 127; c++) atlas.glyphCp(c, 1);
  }

  // --- Geometry ---------------------------------------------------------------------------------

  /** @hot */
  private _contentH(): number {
    return this.state.doc.lineCount * this.metrics.lineH;
  }

  /** @hot */
  private _contentW(): number {
    return (this._maxCols + 2) * this.metrics.cellW;
  }

  /** @hot */
  private _maxTop(): number {
    const s = this.surface;
    const hbar = this._contentW() > s.textW ? Math.round(this._sbCss * this.metrics.dpr) : 0;
    return Math.max(0, this._contentH() + hbar - s.textH);
  }

  /** @hot */
  private _maxLeft(): number {
    return Math.max(0, this._contentW() - this.surface.textW);
  }

  // --- Frame clock --------------------------------------------------------------------------------

  /** @hot Runs stages 0–8 for this editor (called by the FrameScheduler). */
  _runFrame(time: number): void {
    if (this._destroyed) return;
    const st = this.stats;
    const c = st.counters;
    st.begin();
    const marks = __BENCH__ && benchState.marks;

    if (__BENCH__ && marks) performance.mark(STAGE_NAMES[STAGE_SAMPLE]!);
    this._sample(time);
    st.mark(STAGE_SAMPLE);

    const d = this._dirty.swap();
    c[C_TRANSACTIONS] = d.transactions;
    st.mark(STAGE_DRAIN);

    this._viewUpdate(d);
    st.mark(STAGE_UPDATE);

    const dirtyRows = this._layout(d);
    st.mark(STAGE_LAYOUT);

    this._build(dirtyRows, d);
    st.mark(STAGE_BUILD);

    const atlas = this.surface.atlas;
    c[C_GLYPHS_RASTERIZED] = atlas.rasterize(RASTER_CAP, RASTER_MS);
    st.mark(STAGE_RASTER);

    if (!this.device.lost) {
      atlas.upload(this._upload);
      c[C_UPLOAD_ATLAS] = this._upload[0]!;
      c[C_UPLOAD_GLYPH_TABLE] = this._upload[1]!;
      this.surface.upload();
    }
    st.mark(STAGE_UPLOAD);

    this.device.render(this.surface);
    this.device.frame++;
    st.mark(STAGE_DRAW);

    c[C_INSTANCES] = this.surface.streams.top;
    c[C_TARGETS_ALIVE] = 0;
    c[C_IDLE_SLICES] = this.scheduler.idleSlices - this._lastIdleSlices;
    this._lastIdleSlices = this.scheduler.idleSlices;
    c[C_MAX_SLICE_MS] = this.scheduler.maxSliceMs;
    if (this._scrolled) {
      this._scrolled = false;
      const list = this._listeners.scroll;
      for (let i = 0; i < list.length; i++) list[i]!(this);
    }
    st.mark(STAGE_DOM);
    if (__BENCH__ && marks) performance.measure('glyphpad.frame', STAGE_NAMES[STAGE_SAMPLE]!);

    if (st.end()) {
      const list = this._listeners.budgetexceeded;
      for (let i = 0; i < list.length; i++) list[i]!(this);
    }
    if (atlas.overflow) {
      atlas.reset();
      this.scheduler.request(this);
    } else if (atlas.pending > 0 || this._animating || this.surface.restored) {
      this.surface.restored = false;
      this.scheduler.request(this);
    }
  }

  /** @hot Stage 0: sizes, wheel, smooth-scroll animation and thumb drags become one scroll update. */
  private _sample(time: number): void {
    const d = this._dirty.front;
    if ((d.flags & DIRTY_SIZE) !== 0) this._applySize();
    if (this._wheelPending) {
      this._wheelPending = false;
      this._top += this._wheelY;
      this._left += this._wheelX;
      if (this._animating) {
        // Precise deltas shift a running animation, so neither is lost.
        this._toTop += this._wheelY;
        this._toLeft += this._wheelX;
        this._fromTop += this._wheelY;
        this._fromLeft += this._wheelX;
      }
      if (this._wheelSmoothX !== 0 || this._wheelSmoothY !== 0) {
        const baseTop = this._animating ? this._toTop : this._top;
        const baseLeft = this._animating ? this._toLeft : this._left;
        this._fromTop = this._top;
        this._fromLeft = this._left;
        this._toTop = this._clampTop(baseTop + this._wheelSmoothY);
        this._toLeft = this._clampLeft(baseLeft + this._wheelSmoothX);
        // Start one frame back so this frame already moves: starting at `time` gave k = 0, and a
        // wheel event before every frame (Chrome coalesces them per frame) then never moved at all.
        const dt = time - this._lastSample;
        this._animStart = time - (dt > 0 && dt < SMOOTH_MS ? dt : FRAME_MS);
        this._animating = true;
      }
      this._wheelX = this._wheelY = this._wheelSmoothX = this._wheelSmoothY = 0;
    }
    this._lastSample = time;
    if (this._animating) {
      const k = (time - this._animStart) / SMOOTH_MS;
      const e = easeOut(k);
      this._top = this._fromTop + (this._toTop - this._fromTop) * e;
      this._left = this._fromLeft + (this._toLeft - this._fromLeft) * e;
      if (k >= 1) this._animating = false;
    }
    if (this._dragPending) {
      this._dragPending = false;
      const track = this._thumbFor(this._drag);
      const minThumb = this._minThumbCss * this.metrics.dpr;
      const s = this.surface;
      if (this._drag === DRAG_V) this._top = scrollForThumb(track, s.textH, this._contentH(), this._dragPos - this._dragGrab, minThumb);
      else if (this._drag === DRAG_H) this._left = scrollForThumb(track, s.textW, this._contentW(), this._dragPos - this._dragGrab, minThumb);
      this._animating = false;
    }
    this._top = this._clampTop(this._top);
    this._left = this._clampLeft(this._left);
    const m = this.metrics;
    // `| 0` keeps these int32 in optimized code: a double passed to a call that isn't inlined is boxed.
    let topLine = Math.floor(this._top / m.lineH) | 0;
    let fracY = Math.round(this._top - topLine * m.lineH) | 0;
    if (fracY >= m.lineH) {
      topLine++;
      fracY -= m.lineH;
    }
    let leftCol = Math.floor(this._left / m.cellW) | 0;
    let fracX = Math.round(this._left - leftCol * m.cellW) | 0;
    if (fracX >= m.cellW) {
      leftCol++;
      fracX -= m.cellW;
    }
    if (topLine !== this._viewTopLine || leftCol !== this._viewLeftCol || fracX !== this._viewFracX || fracY !== this._viewFracY) {
      if (this._viewTopLine >= 0) this._scrolled = true;
      this._viewTopLine = topLine;
      this._viewLeftCol = leftCol;
      this._viewFracX = fracX;
      this._viewFracY = fracY;
      d.flags |= DIRTY_VIEWPORT | DIRTY_SCROLLBARS;
    }
    const s = this.surface;
    s.topLine = topLine;
    s.leftCol = leftCol;
    s.fracX = fracX;
    s.fracY = fracY;
  }

  /** @hot */
  private _clampTop(v: number): number {
    const max = this._maxTop();
    return v < 0 ? 0 : v > max ? max : v;
  }

  /** @hot */
  private _clampLeft(v: number): number {
    const max = this._maxLeft();
    return v < 0 ? 0 : v > max ? max : v;
  }

  /** @hot Applies the element size to the canvas backing store and the text area. */
  private _applySize(): void {
    const m = this.metrics;
    const w = this.dom.clientWidth;
    const h = this.dom.clientHeight;
    this._cssW = w;
    this._cssH = h;
    const s = this.surface;
    s.dpr = m.dpr;
    s.width = Math.max(1, Math.round(w * m.dpr));
    s.height = Math.max(1, Math.round(h * m.dpr));
    if (this.canvas.width !== s.width) this.canvas.width = s.width;
    if (this.canvas.height !== s.height) this.canvas.height = s.height;
    s.textX = Math.round(this._padCss * m.dpr);
    s.textY = 0;
    s.textW = Math.max(1, s.width - s.textX);
    s.textH = s.height;
  }

  /** @hot Stage 2: maps row slots, long-line indexes and the line table through the changes. */
  private _viewUpdate(d: DirtySet): void {
    const n = d.changes.length;
    if (n === 0) return;
    const rows = this.surface.rows;
    for (let k = 0; k < n; k++) {
      const cs = d.changes[k]!;
      const before = d.docsBefore[k]!;
      const after = k + 1 < n ? d.docsBefore[k + 1]! : this.state.doc;
      for (let s = 0; s < rows.capacity; s++) {
        if (rows.line[s]! < 0) continue;
        const from = rows.from[s]!;
        if (from < 0) {
          rows.flags[s] = rows.flags[s]! | ROW_DIRTY;
          continue;
        }
        const to = this._rowTo[s]!;
        if (cs.touchesRange(from, to)) rows.flags[s] = rows.flags[s]! | ROW_DIRTY;
        const nf = cs.mapPos(from, -1);
        rows.from[s] = nf;
        const line = after.lineNumberAt(nf);
        if (line !== rows.line[s]) {
          rows.line[s] = line;
          rows.flags[s] = rows.flags[s]! | ROW_TEXEL_DIRTY;
        }
        this._rowTo[s] = cs.mapPos(to, 1);
      }
      this._longLines.mapChanges(cs, after);
      this._lineTable.applyChanges(cs, before);
      cs.iterChanges(this._markChanged);
    }
    rows.rebuildWindow();
    d.flags |= DIRTY_SCROLLBARS;
  }

  /** Line end offsets of row slots when laid out (parallel to the row table). */
  private _rowTo = new Int32Array(128);

  /** @hot Change visitor: lines in [fromB, toB] of the new document need their width again. */
  _markLinesChanged(fromB: number, toB: number): void {
    const doc = this.state.doc;
    const a = doc.lineNumberAt(Math.min(fromB, doc.length));
    const b = doc.lineNumberAt(Math.min(toB, doc.length));
    for (let l = a; l <= b && l < this._lineTable.lineCount; l++) {
      if (l === this._maxLine) this._maxStale();
      this._widths.set(l, WIDTH_UNKNOWN);
    }
    if (a < this._widthLine) this._widthLine = a;
    this.scheduler.requestIdle(this);
  }

  /** @hot The longest line changed: rescan every width at idle. */
  private _maxStale(): void {
    this._maxCols = 0;
    this._maxLine = -1;
    this._widthLine = 0;
  }

  /** @hot Stage 3: moves the row window and lays out dirty rows into the frame's cell scratch. */
  private _layout(d: DirtySet): number {
    const s = this.surface;
    const rows = s.rows;
    const m = this.metrics;
    const doc = this.state.doc;
    if ((d.flags & DIRTY_ALL) !== 0 || s.atlasGeneration !== s.atlas.generation) {
      rows.invalidateAll();
      s.atlasGeneration = s.atlas.generation;
    }
    const lineCount = doc.lineCount;
    // Independent of the fractional offset, so the window moves only when the top line changes.
    // `| 0` keeps the bounds (and `line`) int32: a double passed to a call that isn't inlined is boxed.
    const visible = (Math.ceil(s.textH / m.lineH) + 1) | 0;
    const first = Math.max(0, s.topLine - this._overscan) | 0;
    const end = Math.min(lineCount, s.topLine + visible + this._overscan) | 0;
    rows.setWindow(first, Math.max(0, end - first));
    if (this._rowTo.length < rows.capacity) this._growRowTo(rows.capacity);
    this._releaseSlots();

    const viewCols = (Math.ceil(s.textW / m.cellW) + 2) | 0;
    const cells = this._cells;
    cells.reset();
    let n = 0;
    for (let line = first; line < end; line++) {
      const slot = rows.slotOf(line);
      const flags = rows.flags[slot]!;
      let dirty = (flags & ROW_DIRTY) !== 0;
      if (!dirty && (flags & ROW_LONG) !== 0) {
        dirty = s.leftCol < rows.colBase[slot]! + 2 && rows.colBase[slot]! > 0;
        if (s.leftCol + viewCols > rows.colEnd[slot]!) dirty = true;
      }
      if (!dirty) continue;
      if (n === this._dirtySlots.length) this._growDirty();
      this._dirtySlots[n] = slot;
      this._dirtyStart[n] = cells.count;
      this._layoutRow(line, slot, flags, viewCols);
      n++;
    }
    this._dirtyStart[n] = cells.count;
    this.stats.counters[C_DIRTY_ROWS] = n;
    this.stats.counters[C_ROWS_LAID_OUT] = n;
    return n;
  }

  /** @hot Returns the instance storage of slots that left the window to the streams. */
  private _releaseSlots(): void {
    const rows = this.surface.rows;
    const st = this.surface.streams;
    for (let i = 0; i < rows.releasedCount; i++) {
      const r = rows.released[i]!;
      if (rows.line[r]! >= 0 || rows.instStart[r]! < 0) continue;
      st.free(rows.instStart[r]!, rows.instCap[r]!, rows.instCount[r]!);
      rows.instStart[r] = -1;
      rows.instCap[r] = 0;
      rows.instCount[r] = 0;
    }
    rows.releasedCount = 0;
  }

  /** @hot Lays out one dirty row into the frame's cell scratch. */
  private _layoutRow(line: number, slot: number, flags: number, viewCols: number): void {
    const s = this.surface;
    const rows = s.rows;
    const doc = this.state.doc;
    const tab = this.state.tabSize;
    const cells = this._cells;
    const from = doc.lineStart(line);
    const to = doc.lineEnd(line);
    rows.from[slot] = from;
    this._rowTo[slot] = to;
    let colBase = 0;
    if (to - from <= LONG_LINE) {
      scanLine(doc, from, to, tab, 0, 0, 0, INF, INF, to, cells);
      const cols = scanEnd.col | 0;
      rows.colEnd[slot] = INF;
      rows.cols[slot] = cols;
      rows.flags[slot] = flags & ~ROW_LONG;
      this._noteWidth(line, cols);
    } else {
      colBase = this._layoutLongRow(line, slot, flags, viewCols, from, to);
    }
    if (rows.colBase[slot] !== colBase) rows.flags[slot] = rows.flags[slot]! | ROW_TEXEL_DIRTY;
    rows.colBase[slot] = colBase;
  }

  /** @hot Lays out the horizontal window of a long line around the viewport. Returns its first column. */
  private _layoutLongRow(line: number, slot: number, flags: number, viewCols: number, from: number, to: number): number {
    const s = this.surface;
    const rows = s.rows;
    const doc = this.state.doc;
    const tab = this.state.tabSize;
    const wStart = Math.max(0, Math.floor((s.leftCol - H_BLOCK / 2) / H_BLOCK) * H_BLOCK) | 0;
    const wEnd = wStart + viewCols + H_EXTRA;
    const index = this._longLines.get(doc, from, to, tab);
    index.resumeFor(wStart);
    const colBase = Math.max(0, wStart - 2) | 0;
    scanLine(doc, from, to, tab, resume.off, resume.col, colBase, wEnd, INF, to, this._cells);
    rows.colEnd[slot] = scanEnd.done ? INF : scanEnd.col;
    rows.cols[slot] = index.done ? index.scannedCol : -1;
    rows.flags[slot] = flags | ROW_LONG;
    if (index.done) this._noteWidth(line, index.scannedCol);
    return colBase;
  }

  /** @hot Records a line's width in columns (laid-out rows give exact widths for free). */
  private _noteWidth(line: number, cols: number): void {
    if (line >= this._lineTable.lineCount) return;
    this._widths.set(line, cols);
    if (cols > this._maxCols) {
      this._maxCols = cols;
      this._maxLine = line;
      this._widthsChanged = true;
    }
  }

  /** @hot Stage 4: resolves glyphs and colors and writes the instance streams of dirty rows. */
  private _build(n: number, d: DirtySet): void {
    const s = this.surface;
    const rows = s.rows;
    const st = s.streams;
    const atlas = s.atlas;
    const cells = this._cells;
    const fg = this._theme.foreground;
    const inv = this._theme.invisible;
    for (let k = 0; k < n; k++) {
      const slot = this._dirtySlots[k]!;
      const c0 = this._dirtyStart[k]!;
      const count = this._dirtyStart[k + 1]! - c0;
      let start = rows.instStart[slot]!;
      const old = rows.instCount[slot]!;
      if (start >= 0 && (rows.instCap[slot]! < count || count === 0)) {
        st.free(start, rows.instCap[slot]!, old);
        start = -1;
        rows.instStart[slot] = -1;
        rows.instCap[slot] = 0;
        rows.instCount[slot] = 0;
      }
      if (count > 0 && start < 0) {
        start = st.alloc(count);
        rows.instStart[slot] = start;
        rows.instCap[slot] = InstanceStreams.classSize(count);
        rows.instCount[slot] = 0;
      }
      const prev = rows.instCount[slot]!;
      const base = rows.colBase[slot]!;
      const slotBits = slot << 16;
      for (let i = 0; i < count; i++) {
        const ci = c0 + i;
        const info = cells.info[ci]!;
        const at = start + i;
        st.cell[at] = (slotBits | (cells.col[ci]! - base)) >>> 0;
        st.glyph[at] = (info & INFO_MULTI) !== 0 ? atlas.glyphUnits(cells.units, cells.ustart[ci]!, cells.ulen[ci]!, info) : atlas.glyphCp(cells.cp[ci]!, info);
        st.fg[at] = (info & INFO_INVISIBLE) !== 0 ? inv : fg;
      }
      if (count > 0) {
        if (prev > count) st.glyph.fill(0, start + count, start + prev);
        const hi = prev > count ? prev : count;
        st.markDirty(STREAM_CELL, start, start + count);
        st.markDirty(STREAM_GLYPH, start, start + hi);
        st.markDirty(STREAM_FG, start, start + count);
        rows.instCount[slot] = count;
      }
      rows.flags[slot] = rows.flags[slot]! & ~ROW_DIRTY;
    }
    if (this._widthsChanged) {
      this._widthsChanged = false;
      d.flags |= DIRTY_SCROLLBARS;
    }
    if ((d.flags & DIRTY_SCROLLBARS) !== 0) this._buildScrollbars();
  }

  /** @hot Scrollbar thumbs as rectangles (drawn in GL; the DOM layer only hit-tests). */
  private _buildScrollbars(): void {
    const s = this.surface;
    const dpr = this.metrics.dpr;
    const sb = Math.round(this._sbCss * dpr) | 0;
    const inset = Math.max(1, Math.round(2 * dpr)) | 0;
    s.reserveRects(2);
    let n = 0;
    // Thumbs snap to device pixels; int32 values also pass to `_rect` without boxing (MEM-2).
    const vTrack = this._thumbFor(DRAG_V);
    if (thumb.size > 0 && vTrack > 0) {
      n = this._rect(n, s.width - sb + inset, Math.round(thumb.pos) | 0, sb - 2 * inset, Math.round(thumb.size) | 0, this._drag === DRAG_V);
    }
    const hTrack = this._thumbFor(DRAG_H);
    if (thumb.size > 0 && hTrack > 0) {
      n = this._rect(n, Math.round(thumb.pos) | 0, s.height - sb + inset, Math.round(thumb.size) | 0, sb - 2 * inset, this._drag === DRAG_H);
    }
    s.rectCount = n;
    s.rectsDirty = true;
  }

  /** @hot */
  private _rect(i: number, x: number, y: number, w: number, h: number, active: boolean): number {
    const s = this.surface;
    const o = i * RECT_FLOATS;
    s.rects[o] = x;
    s.rects[o + 1] = y;
    s.rects[o + 2] = w;
    s.rects[o + 3] = h;
    s.rectBits[o + 4] = active ? this._theme.scrollbarThumbActive : this._theme.scrollbarThumb;
    return i + 1;
  }

  // --- Idle clock ---------------------------------------------------------------------------------

  /** @hot Idle task: computes line widths (for the horizontal scroll range) in time slices. */
  _idle(deadline: number): boolean {
    if (this._destroyed) return false;
    const doc: TextBuffer = this.state.doc;
    const tab = this.state.tabSize;
    const n = Math.min(doc.lineCount, this._lineTable.lineCount);
    const before = this._maxCols;
    while (this._widthLine < n) {
      if ((this._widthLine & 63) === 0 && performance.now() > deadline) break;
      const line = this._widthLine;
      if (this._widths.get(line) !== WIDTH_UNKNOWN) {
        this._widthLine++;
        continue;
      }
      const from = doc.lineStart(line);
      const to = doc.lineEnd(line);
      if (to - from <= LONG_LINE) {
        this._noteWidth(line, lineColumns(doc, from, to, tab));
      } else {
        const index = this._longLines.get(doc, from, to, tab);
        while (index.step() && performance.now() < deadline) {
          // one checkpoint interval per step
        }
        if (!index.done) break;
        this._noteWidth(line, index.scannedCol);
      }
      this._widthLine++;
    }
    if (this._maxCols !== before) {
      this._dirty.front.flags |= DIRTY_SCROLLBARS;
      this.scheduler.request(this);
    }
    return this._widthLine < n;
  }

  /** @cold */
  private _growDirty(): void {
    const a = new Int32Array(this._dirtySlots.length * 2);
    a.set(this._dirtySlots);
    this._dirtySlots = a;
    const b = new Int32Array(a.length + 1);
    b.set(this._dirtyStart);
    this._dirtyStart = b;
  }

  /** @cold */
  private _growRowTo(n: number): void {
    const a = new Int32Array(n);
    a.set(this._rowTo);
    this._rowTo = a;
  }
}

