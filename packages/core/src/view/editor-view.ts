import { benchState } from '../frame/bench-state.js';
import { redoDepth, undoDepth } from '../commands/history.js';
import { DIRTY_ALL, DIRTY_SCROLLBARS, DIRTY_SELECTION, DIRTY_SIZE, DIRTY_VIEWPORT, type DirtySet, DoubleDirtySet } from '../frame/dirty.js';
import { type FrameBudgetGroup, type FrameClient, FrameScheduler, type IdleTask } from '../frame/scheduler.js';
import {
  C_ACTIVE_HOLDS,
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
import { canvas2dRenderer, type RenderDevice } from '../render/renderer.js';
import { FRAME_BG, FRAME_FG, FrameData, type FrameInfo } from '../render/frame-info.js';
import type { FrameGraph } from '../gpu/graph.js';
import { frameGraphModule } from '../render/pass.js';
import { InstanceStreams, STREAM_CELL, STREAM_FG, STREAM_GLYPH } from '../render/instances.js';
import { RECT_FLOATS, Surface } from '../render/surface.js';
import { parseColor, STYLE_BOLD, STYLE_ITALIC, STYLE_LINE, STYLE_SQUIGGLE, STYLE_STRIKE, STYLE_UNDERLINE } from '../soa/intern.js';
import { ChunkedLineTable, type LineColumn } from '../soa/line-table.js';
import { RangeCursor, type RangeSet } from '../soa/range-set.js';
import { type Extension, Facet } from '../state/extension.js';
import { EditorState, Transaction, type TransactionSpec } from '../state/transaction.js';
import type { TextBuffer } from '../text/piece-tree.js';
import { contextKey, ContextKeys, detectPlatform } from './context-keys.js';
import { InputController } from './input.js';
import { type FontOptions, type GridMetrics, measureFont } from './metrics.js';
import { type ContextMenuInfo, MouseController, type MouseOptions } from './mouse.js';
import { easeOut, isNotchedWheel, normalizeWheel, scrollForThumb, thumb, thumbGeometry } from './scroll.js';
import { lightTheme, type ResolvedTheme, resolveTheme, systemColors, type Theme } from './theme.js';
import { ViewCommandRegistry } from './view-commands.js';
import {
  Decoration,
  decorations,
  type DomEventHandler,
  domEventHandlers,
  exceptionSink,
  type GutterSpec,
  gutters,
  hiddenLines,
  inputHandler,
  type LayerSink,
  logException,
  mouseSelectionStyle,
  type MouseSelectionStyle,
  type PluginValue,
  renderLayer,
  styles,
  updateListener,
  type ViewPlugin,
  viewPlugin,
  ViewUpdate,
} from './plugin.js';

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
  /** Ctrl/Cmd-wheel and trackpad pinch change the font size (zoom). Default false. */
  zoom?: boolean;
}

export interface EditorViewConfig {
  /** Element the editor is appended to. Its size is the editor's size. */
  parent?: HTMLElement;
  state?: EditorState;
  /** Shorthand for `state: EditorState.create({ doc, extensions })`. */
  doc?: string;
  /** Extensions for the state created from `doc` (ignored with `state`). */
  extensions?: Extension;
  /** A shared Device (opt-in, §7.6.2). Without it the editor gets a private Device. */
  gpu?: RenderDevice;
  /** Options for the private Device. */
  gpuOptions?: GpuDeviceOptions;
  /**
   * Renderer of the private Device: 'auto' (default) uses WebGL2 and falls back to Canvas2D when
   * WebGL2 is unavailable and the initial state has `canvas2d()` from glyphpad/canvas2d (basicSetup
   * includes it); 'canvas2d' uses that fallback even when WebGL2 works (§7.4).
   */
  renderer?: 'auto' | 'webgl2' | 'canvas2d';
  font?: FontOptions;
  theme?: Partial<Theme>;
  scrollbars?: ScrollbarOptions;
  wheel?: WheelOptions;
  /** Mouse and touch gestures (plan §9.2). */
  mouse?: MouseOptions;
  /** Rows laid out above and below the viewport. Default 4. */
  overscan?: number;
  /** Text padding on the left, CSS px. Default 4. */
  paddingLeft?: number;
  /** Show the stats overlay (development aid; needs `statsOverlay()` from glyphpad/stats). */
  statsOverlay?: boolean;
  /** Accessible name of the editor (the input element's `aria-label`). Default 'Editor content'. */
  ariaLabel?: string;
  /** Caret blink half-period in ms; 0 keeps the caret on. Default 530, and 0 with reduced motion. */
  caretBlink?: number;
  /**
   * Run plugin GPU passes. False skips them as the Canvas2D renderer does (§7.5.6): each enabled pass
   * fires `renderpassunsupported` once and only its `fallback2d` runs. Default true.
   */
  gpuPasses?: boolean;
}

export type StatsOverlayFactory = (parent: HTMLElement, stats: FrameStats) => { destroy(): void };

/** The stats overlay, provided by `statsOverlay()` from glyphpad/stats. */
export const statsOverlayView = Facet.define<StatsOverlayFactory, StatsOverlayFactory | null>({
  name: 'statsOverlayView',
  combine: (values) => values[0] ?? null,
});

export type ViewEvent = 'scroll' | 'theme' | 'budgetexceeded' | 'passerror' | 'renderpassunsupported' | 'contextlost' | 'contextrestored';
export type ViewListener = (view: EditorView) => void;
export type ContextMenuListener = (view: EditorView, info: ContextMenuInfo) => void;

/** @pluginSurface Keeps frames coming while held (plan §7.5.4). */
export interface FrameHold {
  readonly id: string;
  /** Idempotent. */
  release(): void;
}

const INF = NO_LIMIT;
const EMPTY_ERRORS: ReadonlyMap<string, string> = new Map();
const WIDTH_UNKNOWN = 0xffffffff;
/** `_widthLine` when no scan is pending, and `_widthEnd` for "to the end of the document". */
const WIDTH_ALL = 0x7fffffff;
const H_BLOCK = 1024;
const H_EXTRA = 2048;
const RASTER_CAP = 512;
const RASTER_MS = 1;
const SMOOTH_MS = 120;
/** Duration of the eased end of an animated scroll jump: 4 frames at 60 Hz. */
const JUMP_MS = 4000 / 60;
/** An animated jump eases over at most this fraction of the text area's height (or width). */
const JUMP_TAIL = 0.5;
const FRAME_MS = 1000 / 60;
const GESTURE_MS = 150;
/**
 * Precise (trackpad) scrolling, once steady (SMOOTH_RUN input frames in a row), moves each frame by
 * the input's smoothed speed plus CATCH_UP of what it still owes the input, never more than
 * MAX_BEHIND device px behind it, instead of by each frame's raw delta. macOS sends whole CSS px
 * deltas, so a slowing flick arrives as 2 2 1 2 1 1 0 1 0 0 1 px a frame; smoothed, it decelerates
 * evenly at fractional positions, which the glyph shader antialiases. A frame whose event is late
 * (about one in ten at 120 Hz) moves at the smoothed speed, at most FILL_FRAMES in a row, and the
 * events after it are owed that much less.
 */
const SMOOTH_RUN = 3;
/** Input frames this close count as in a row: one 60 Hz frame, or up to two at 120 Hz. */
const RUN_GAP_MS = 25;
/** Input older than this has stopped: no more predicted steps, the rest is caught up. */
const INPUT_GAP_MS = 70;
/** Weight of each input frame in the smoothed speed, for the smallest deltas; 1 at VEL_FAST_PX. */
const VEL_ALPHA = 0.2;
const VEL_FAST_PX = 40;
/** Fraction of the distance still owed to the input that each frame makes up. */
const CATCH_UP = 0.15;
/** Most device px an input frame leaves the scroll behind the input. */
const MAX_BEHIND = 6;
/**
 * Frames with no event keep moving at the smoothed speed while the scroll is less than this many
 * frames of motion (or MAX_BEHIND device px, if more) ahead of the input: two late frames at speed,
 * or the sparse events at the very end of a flick.
 */
const FILL_FRAMES = 2;
/** Frames of motion slow scrolling may run ahead of the input. */
const SLOW_LEAD = 3;
/** Device px a frame below which motion is smoothed; faster motion is 1:1 (whole-pixel noise is small). */
const SLOW_PX = 8;
/** Device px left to catch up below which a settling scroll finishes. */
const SETTLE_PX = 0.05;
/** Time constant of the FrameInfo.scrollVelocity moving average. */
const VELOCITY_TAU_MS = 50;
/** A gap between frames longer than this restarts the velocity estimate from 0. */
const VELOCITY_GAP_MS = 250;
const HOLD_WARN_MS = 30_000;
const AXIS_X = 1;
const AXIS_Y = 2;
const DRAG_V = 1;
const DRAG_H = 2;

// Rectangle colors by palette index: a uint32 color above 2^31 passed to a call that isn't inlined is boxed (MEM-2).
const PAL_THUMB = 0;
const PAL_THUMB_ACTIVE = 1;
const PAL_SELECTION = 2;
const PAL_SELECTION_INACTIVE = 3;
const PAL_CARET = 4;
const PAL_COMPOSITION = 5;
/** Rectangles whose color is written after `_cellRect` (decorations, render layers). */
const PAL_RAW = 6;
const GUTTER_BIT = 0x8000;
const MAX_GUTTER = 64;

const CTX_KEYS: readonly (readonly [string, 'boolean' | 'number' | 'string', string])[] = [
  ['editorFocus', 'boolean', 'The editor has keyboard focus'],
  ['editorTextFocus', 'boolean', 'The editor text (not a panel inside it) has focus'],
  ['readOnly', 'boolean', 'The document is read-only'],
  ['composing', 'boolean', 'An IME composition is in progress'],
  ['hasSelection', 'boolean', 'Some selection range is non-empty'],
  ['hasMultipleSelections', 'boolean', 'More than one cursor or range'],
  ['cursorCount', 'number', 'Number of selection ranges'],
  ['languageId', 'string', 'Language of the document'],
  ['canUndo', 'boolean', 'Undo would apply'],
  ['canRedo', 'boolean', 'Redo would apply'],
  ['overwriteMode', 'boolean', 'Typing overwrites'],
  ['wordWrap', 'boolean', 'Lines wrap'],
  ['isMac', 'boolean', 'Running on macOS or iOS'],
  ['isWindows', 'boolean', 'Running on Windows'],
  ['isLinux', 'boolean', 'Running on Linux'],
  ['tabFocusMode', 'boolean', 'Tab moves focus instead of being bound'],
];
const CTX_EDITOR_FOCUS = 0;
const CTX_EDITOR_TEXT_FOCUS = 1;
const CTX_READ_ONLY = 2;
const CTX_COMPOSING = 3;
const CTX_HAS_SELECTION = 4;
const CTX_HAS_MULTIPLE_SELECTIONS = 5;
const CTX_CURSOR_COUNT = 6;
const CTX_CAN_UNDO = 8;
const CTX_CAN_REDO = 9;
const CTX_IS_MAC = 12;
const CTX_IS_WINDOWS = 13;
const CTX_IS_LINUX = 14;
const CTX_TAB_FOCUS_MODE = 15;

/** @cold The private Device of a view: WebGL2, or Canvas2D when asked for or when WebGL2 is unavailable (§7.4). */
function privateDevice(canvas: HTMLCanvasElement, config: EditorViewConfig, state: EditorState): RenderDevice {
  const fallback = state.facet(canvas2dRenderer);
  const options = config.gpuOptions ?? {};
  if (fallback !== null && config.renderer === 'canvas2d') return fallback(options);
  try {
    return GpuDevice._private(canvas, options);
  } catch (e) {
    if (fallback === null || config.renderer === 'webgl2') throw e;
    return fallback(options);
  }
}

export class EditorView implements FrameClient, IdleTask {
  readonly dom: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly stats = new FrameStats();
  readonly scheduler: FrameScheduler;
  readonly device: RenderDevice;
  readonly surface: Surface;
  state: EditorState;
  metrics: GridMetrics;

  _needsFrame = false;
  _focused = false;
  _visible = true;
  readonly _budget: FrameBudgetGroup;

  private _theme: ResolvedTheme;
  private _themeSpec: Theme;
  /** The theme in effect: `_themeSpec`, or the system colors under forced colors. */
  private _themeShown: Theme;
  private readonly _forced: MediaQueryList | null;
  private readonly _palette = new Uint32Array(7);
  private readonly _font: FontOptions;
  private readonly _baseSize: number;
  private readonly _wheelZoom: boolean;
  private _zoomAcc = 0;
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
  /** Frame time of the last frame with precise wheel input, and how many such frames in a row. */
  private _inputFrame = -1e9;
  private _inputRun = 0;
  /** Smoothed speed of the precise input, device px per ms. */
  private _velX = 0;
  private _velY = 0;
  /** Device px the precise input has sent that the scroll hasn't moved yet (< 0: ahead of it). */
  private _owedX = 0;
  private _owedY = 0;
  /** Direction of the last smoothed step per axis, so a settling scroll never steps back. */
  private _dirX = 0;
  private _dirY = 0;
  /** This frame draws at the exact (fractional) scroll position: smoothed or animated motion. */
  private _exact = false;
  /** Smoothed motion hasn't come to rest on a whole device pixel yet. */
  private _unsnapped = false;
  private _animating = false;
  private _animStart = 0;
  /** Duration of the running animation: SMOOTH_MS for the wheel, JUMP_MS for a jump. */
  private _animMs = SMOOTH_MS;
  /** The scroll position was cut since the last frame: that isn't motion. */
  private _cut = false;
  /** An animated jump's progress, 0–1, or -1: its vertical thumb glides from _jumpTop to the target. */
  private _jumpE = -1;
  private _jumpTop = 0;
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
  /** Font style bits per cell of the row being decorated (scratch). */
  private _cellStyle = new Uint8Array(256);
  private _dirtySlots = new Int32Array(256);
  private _dirtyStart = new Int32Array(257);
  private readonly _longLines = new LongLineCache();
  private _lineTable: ChunkedLineTable;
  private _widths: LineColumn<Uint32Array>;
  private _maxCols = 0;
  private _maxLine = -1;
  private _widthLine = 0;
  /**
   * The idle width scan covers lines [_widthLine, _widthEnd): past _widthEnd every width is known.
   * Without the end, an edit in the middle of a huge document made the scan walk every later line
   * again (a line-table lookup each) on every keystroke.
   */
  private _widthEnd = WIDTH_ALL;
  /** The document `_markLinesChanged` reads positions in (set per change set by `_viewUpdate`). */
  private _markDoc: TextBuffer | null = null;
  private _widthsChanged = false;
  private readonly _upload = new Float64Array(2);
  private readonly _listeners: Record<ViewEvent, ViewListener[]> & { contextmenu: ContextMenuListener[] } = {
    scroll: [],
    budgetexceeded: [],
    theme: [],
    passerror: [],
    renderpassunsupported: [],
    contextlost: [],
    contextrestored: [],
    contextmenu: [],
  };
  // GPU passes (§7.5): the frame graph exists only while the configuration has a renderPass.
  private readonly _frame = new FrameData();
  private _graph: FrameGraph | null = null;
  /** What this view can draw (§7.5.6). */
  readonly capabilities: { readonly gpuPasses: boolean };
  /** The pass id the last `passerror`, `renderpassunsupported` or pass `budgetexceeded` is about; '' for the core budget. */
  passEvent = '';
  private _passConfig: unknown = null;
  private _reducedMotion = false;
  private _holdCount = 0;
  private _holdQuietSince = 0;
  private _holdWarned = false;
  private _born = -1;
  private _prevFrame = -1;
  private _prevScrollX = 0;
  private _prevScrollY = 0;
  /** Benchmark hooks: [pinned, x, y] scroll velocity in CSS px/s. */
  readonly _velocityPin = new Float64Array(3);
  private _overlay: { destroy(): void } | null = null;
  private _destroyed = false;
  private readonly _cleanup: (() => void)[] = [];
  private _lastIdleSlices = 0;

  /** Context keys for a binding layer's when-clauses (§8.3). */
  readonly context = new ContextKeys();
  /** Command lookup and execution over plugin, view and headless commands (§10). */
  readonly commands: ViewCommandRegistry;
  private readonly _input: InputController;
  private readonly _mouse: MouseController;
  private readonly _ctxSlots: Int32Array;
  private _ctxPlugins: readonly { readonly slot: number; readonly compute: (view: EditorView) => unknown }[] = [];
  private _ctxPluginSpecs: unknown = null;

  // Caret and selection (rect layers). Endpoint lines and columns are cached per selection.
  private readonly _blinkMs: number;
  private _blinkStart = 0;
  private _blinkReset = true;
  private _caretOn = true;
  private _blinkTimer = 0;
  private readonly _blinkWake = (): void => {
    this._blinkTimer = 0;
    this.scheduler.request(this);
  };
  private _selFor: unknown = null;
  private _selDoc: unknown = null;
  private _selCount = 0;
  /** Per range: from line, from column, to line, to column, head line, head column. */
  private _selGeo = new Int32Array(6 * 8);
  // Extensions (§8.2–§8.7): plugin instances, the reused update, decorations and gutters.
  private _plugins: { readonly plugin: ViewPlugin; value: PluginValue | null }[] = [];
  private _pluginSpecs: readonly ViewPlugin[] = [];
  private _extConfig: unknown = null;
  private readonly _pu: ViewUpdate;
  private readonly _lu: ViewUpdate;
  private _puTop = -1;
  private _puEnd = -1;
  private _puFocus = false;
  private _updating = false;
  private readonly _deferred: Transaction[] = [];
  private readonly _domTypes = new Set<string>();
  private _decoSets: RangeSet[] = [];
  private _decoPrev: RangeSet[] = [];
  private _decoCount = 0;
  private readonly _deco = new RangeCursor();
  private _gutters: readonly GutterSpec[] = [];
  private readonly _gutterX = new Int32Array(9);
  private readonly _gutterW = new Int32Array(8);
  private readonly _gutterColor = new Uint32Array(8);
  private _gutterCols = 0;
  private _gutterLines = -1;
  private _gutterDeps = false;
  private readonly _gutterText = new Uint32Array(MAX_GUTTER);
  private readonly _gCol = new Uint16Array(8 * MAX_GUTTER);
  private readonly _gGlyph = new Uint32Array(8 * MAX_GUTTER);
  private readonly _gFg = new Uint32Array(8 * MAX_GUTTER);
  private _gutterState: EditorState | null = null;
  private _layers: readonly { readonly under?: boolean; build: (view: EditorView, sink: LayerSink, a: number, b: number) => void }[] = [];
  private _sinkN = 0;
  private readonly _sink: LayerSink;
  /** The style table decoration values index (§8.4). */
  readonly styles = styles;

  /** Change visitor, created once (MEM-2). */
  private readonly _markChanged = (_fromA: number, _toA: number, fromB: number, toB: number): void => this._markLinesChanged(fromB, toB);

  constructor(config: EditorViewConfig = {}) {
    this.state = config.state ?? EditorState.create({ doc: config.doc ?? '', extensions: config.extensions ?? [] });
    this.commands = new ViewCommandRegistry(this);
    this._pu = new ViewUpdate(this);
    this._lu = new ViewUpdate(this);
    this._sink = {
      cells: (line, c0, c1, color, h = 0) => {
        this._sinkN = this._raw(this._sinkN, this._cellRect(this._sinkN, line, c0, c1, 0, h, PAL_RAW), color);
      },
      range: (from, to, color) => {
        const doc = this.state.doc;
        const line = doc.lineNumberAt(from);
        const start = doc.lineStart(line);
        const tab = this.state.tabSize;
        const c0 = cellColumnAt(doc, start, from, tab);
        const c1 = cellColumnAt(doc, start, Math.min(to, doc.lineEnd(line)), tab);
        this._sinkN = this._raw(this._sinkN, this._cellRect(this._sinkN, line, c0, c1, 0, 0, PAL_RAW), color);
      },
      rect: (x, y, w, h, color) => {
        this._sinkN = this._raw(this._sinkN, this._rectAt(this._sinkN, x | 0, y | 0, w | 0, h | 0, PAL_RAW), color);
      },
      box: (line, col, x, y, w, h, color) => {
        const s = this.surface;
        const m = this.metrics;
        const left = Math.round(s.textX + (col - s.leftCol) * m.cellW - s.fracX) + x;
        if (left < s.textX - w || left >= s.textX + s.textW) return;
        if (this._isHidden(line)) return;
        const top = s.textY + (this.rowOfLine(line) - s.topLine) * m.lineH - s.fracY + y;
        this._sinkN = this._raw(this._sinkN, this._rectAt(this._sinkN, left | 0, top | 0, w | 0, h | 0, PAL_RAW), color);
      },
    };
    this.scheduler = FrameScheduler.of(globalThis.document);
    this._font = { ...config.font };
    this._baseSize = config.font?.size ?? 14;
    this._wheelZoom = config.wheel?.zoom === true;
    this._themeSpec = this._themeShown = { ...lightTheme, ...config.theme };
    this._theme = resolveTheme(this._themeSpec);
    this._fillPalette();
    this._forced = typeof matchMedia === 'function' ? matchMedia('(forced-colors: active)') : null;
    this._overscan = config.overscan ?? 4;
    this._padCss = config.paddingLeft ?? 4;
    this._sbCss = config.scrollbars?.size ?? 12;
    this._minThumbCss = config.scrollbars?.minThumb ?? 24;
    const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    const reduced = motion?.matches ?? false;
    this._reducedMotion = reduced;
    this._smoothWheel = (config.wheel?.smooth ?? true) && !reduced;
    this._blinkMs = reduced ? 0 : (config.caretBlink ?? 530);

    const dom = document.createElement('div');
    dom.className = 'glyphpad';
    // `clip`, not just `hidden`: an overflow:hidden box can still be scrolled by the browser, and it
    // does so to bring the hidden textarea's caret into view, which shifts the canvas and clips the
    // text. `hidden` stays as the fallback, with the scroll listener below undoing any scroll.
    dom.style.cssText = 'position:relative;overflow:hidden;overflow:clip;width:100%;height:100%;overscroll-behavior:contain;touch-action:none';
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
    this.device = config.gpu?._room() ?? privateDevice(canvas, config, this.state);
    // Plugin GPU passes need WebGL2; on the Canvas2D renderer only their `fallback2d` runs (§7.5.6).
    this.capabilities = { gpuPasses: config.gpuPasses !== false && this.device.kind === 'webgl2' && !this.device.overlay };
    this._budget = this.device;
    this.surface = this._newSurface(canvas);
    const doc = this.state.doc;
    this._lineTable = new ChunkedLineTable(doc.lineCount);
    this._widths = this._lineTable.defineColumn('widthCols', Uint32Array, WIDTH_UNKNOWN);
    if (!config.parent) dom.remove();

    this._input = new InputController(this);
    if (config.ariaLabel) this._input.textarea.setAttribute('aria-label', config.ariaLabel);
    dom.appendChild(this._input.textarea);
    this._input.attach((target, type, fn) => this._listen(target, type, fn));
    this._addScrollbarLayer();
    this._listen(dom, 'wheel', (e) => this._onWheel(e as WheelEvent), { passive: false });
    this._listen(dom, 'scroll', () => {
      if (dom.scrollTop !== 0) dom.scrollTop = 0;
      if (dom.scrollLeft !== 0) dom.scrollLeft = 0;
    });
    this._mouse = new MouseController(this, config.mouse);
    this._mouse.attach((target, type, fn, capture) => this._listen(target, type, fn, capture ? { capture } : undefined));
    this._ctxSlots = this._declareContext();
    this.context._refresh = () => this._refreshContext();
    this.context._stale = true;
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
    const forced = this._forced;
    if (forced && typeof forced.addEventListener === 'function') this._listen(forced, 'change', () => this._applyTheme());
    if (forced?.matches) this._applyTheme();
    if (motion && typeof motion.addEventListener === 'function') {
      this._listen(motion, 'change', () => {
        this._reducedMotion = motion.matches;
        this.scheduler.request(this);
      });
    }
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

  /** Applies a transaction (or a spec, which becomes one) and schedules a frame. Bound, so commands can call it detached. */
  readonly dispatch = (tr: Transaction | TransactionSpec): void => {
    this.update(tr instanceof Transaction ? tr : this.state.update(tr));
  };

  /** @hot Event clock: takes the new state; rendering happens on the next frame. */
  update(tr: Transaction): void {
    if (this._updating) {
      this._deferred.push(tr);
      return;
    }
    if (this._input.composing && tr.annotation(Transaction.composition) !== true) tr = this._endCompositionFor(tr);
    const before = this.state.doc;
    const prev = this.state;
    this.state = tr.state;
    if (this._plugins.length > 0) this._pu.transactions.push(tr);
    const d = this._dirty.front;
    d.transactions++;
    if (tr.docChanged) d.addChange(tr.changes, before);
    if (tr.docChanged || tr.state.selection !== prev.selection) {
      d.flags |= DIRTY_SELECTION;
      this._blinkReset = true;
      this._input.markDirty();
    }
    if (tr.scrollIntoView) {
      const sel = tr.state.selection;
      this.scrollIntoView(sel.head(sel.main));
    }
    this.scheduler.request(this);
    this._afterUpdate();
    const listeners = tr.state.facet(updateListener);
    if (listeners.length > 0) this._notify(listeners, tr, prev);
  }

  /** @cold Event-clock update listeners (§8.7): one transaction each, errors to the exception sink. */
  private _notify(listeners: readonly ((u: ViewUpdate) => void)[], tr: Transaction, prev: EditorState): void {
    const u = this._lu;
    u.state = tr.state;
    u.startState = prev;
    u.transactions.length = 0;
    u.transactions.push(tr);
    u.docChanged = tr.docChanged;
    u.selectionSet = tr.docChanged || tr.state.selection !== prev.selection;
    u.configChanged = tr.state.config !== prev.config;
    u.viewportChanged = u.focusChanged = u.geometryChanged = false;
    for (let i = 0; i < listeners.length; i++) {
      try {
        listeners[i]!(u);
      } catch (e) {
        logException(tr.state, e, 'updateListener');
      }
    }
    u.transactions.length = 0;
  }

  /**
   * @cold A transaction from elsewhere arrived mid-composition. The composed text is committed at
   * the main cursor only, which leaves the document exactly as `tr` saw it, and `tr` is re-created
   * on the new state.
   */
  private _endCompositionFor(tr: Transaction): Transaction {
    this._input.commitComposition(false);
    return this.state.update({
      changes: tr.changes,
      selection: tr.selectionSet ? tr.selection : undefined,
      effects: tr.effects,
      annotations: tr.annotations,
      scrollIntoView: tr.scrollIntoView,
      time: tr.time,
    });
  }

  /** @hot Context keys and command-change listeners after a state change. */
  private _afterUpdate(): void {
    this.context._stale = true;
    if (this.context.observed) this._refreshContext();
    this.commands._check();
  }

  /** Replaces the state (a new document): everything is laid out again. */
  setState(state: EditorState): void {
    if (this._input.composing) this._input.commitComposition(false);
    this.state = state;
    this._lineTable = new ChunkedLineTable(state.doc.lineCount);
    this._widths = this._lineTable.defineColumn('widthCols', Uint32Array, WIDTH_UNKNOWN);
    this._maxCols = 0;
    this._maxLine = -1;
    this._widthLine = 0;
    this._widthEnd = WIDTH_ALL;
    const d = this._dirty.front;
    d.clear();
    d.flags |= DIRTY_ALL | DIRTY_SCROLLBARS | DIRTY_VIEWPORT;
    this.surface.rows.clear();
    this.surface.rows.releasedCount = 0;
    this.surface.rows.dropStorage();
    this.surface.streams.reset();
    this._top = 0;
    this._left = 0;
    d.flags |= DIRTY_SELECTION;
    this._input.markDirty();
    this.scheduler.request(this);
    this.scheduler.requestIdle(this);
    this._afterUpdate();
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

  /** Line height in CSS px. */
  get lineHeight(): number {
    return this.metrics.lineH / this.metrics.dpr;
  }

  /** Lines that fit in the text area (the last one may be partly visible). */
  get visibleLineCount(): number {
    return Math.max(1, Math.floor(this.surface.textH / this.metrics.lineH));
  }

  /** Whether the editor's input element has focus. */
  get hasFocus(): boolean {
    return this._input.focused;
  }

  /** The hidden textarea that receives keyboard, IME and clipboard input (§8.3). */
  get inputTarget(): HTMLTextAreaElement {
    return this._input.textarea;
  }

  /** An IME composition is in progress. */
  get isComposing(): boolean {
    return this._input.composing;
  }

  /** Tab moves focus: a context key (`tabFocusMode`) that binding layers check before binding Tab. */
  get tabFocusMode(): boolean {
    return this.context.get('tabFocusMode') === true;
  }

  set tabFocusMode(on: boolean) {
    this.context.setSlot(this._ctxSlots[CTX_TAB_FOCUS_MODE]!, on);
  }

  focus(): void {
    this._input.textarea.focus({ preventScroll: true });
  }

  blur(): void {
    if (this.hasFocus) this._input.textarea.blur();
  }

  /** Runs a command by id or `commands.resolve` handle; false when unknown, disabled or not applied. */
  exec(id: string | number, args?: unknown): boolean {
    return this.commands.exec(id, args);
  }

  /** Scrolls to a position in CSS px; applied on the next frame. */
  scrollTo(pos: { top?: number; left?: number }): void {
    const dpr = this.metrics.dpr;
    this._scrollJumpTo(pos.top !== undefined ? pos.top * dpr : this._top, pos.left !== undefined ? pos.left * dpr : this._left);
  }

  /** Scrolls so `pos` is visible: `y` 'nearest' (default) or 'center', with `margin` CSS px. */
  scrollIntoView(pos: number, options: { y?: 'nearest' | 'center'; margin?: number } = {}): void {
    const m = this.metrics;
    const doc = this.state.doc;
    const line = doc.lineNumberAt(pos);
    const col = cellColumnAt(doc, doc.lineStart(line), pos, this.state.tabSize);
    const margin = (options.margin ?? 0) * m.dpr;
    const s = this.surface;
    const y = this.rowOfLine(line) * m.lineH;
    let top = this._top;
    let left = this._left;
    if (options.y === 'center') top = y - (s.textH - m.lineH) / 2;
    else if (y - margin < top) top = y - margin;
    else if (y + m.lineH + margin > top + s.textH) top = y + m.lineH + margin - s.textH;
    const x = col * m.cellW;
    if (x - margin < left) left = x - margin;
    else if (x + m.cellW + margin > left + s.textW) left = x + m.cellW + margin - s.textW;
    this._scrollJumpTo(top, left);
  }

  /**
   * Moves the scroll position (device px) for scrollTo and scrollIntoView. A jump of more than a line
   * (cmd+up/down, page keys, go-to-line) cuts to within JUMP_TAIL of the text area from the target
   * and eases the rest over JUMP_MS, with the vertical thumb gliding the whole way. None of it is
   * reported as motion (FrameInfo.scrollVelocity stays 0), so passes such as motion blur stay off.
   * With reduced motion it cuts to the target. A line or less moves directly, as before.
   */
  private _scrollJumpTo(top: number, left: number): void {
    top = this._clampTop(top);
    left = this._clampLeft(left);
    const lh = this.metrics.lineH;
    this._animating = false;
    const farY = Math.abs(top - this._top) > lh;
    if (farY || Math.abs(left - this._left) > lh) {
      this._animating = !this._reducedMotion;
      // Only one axis eases, vertical when it moves far; the other axis cuts.
      const tail = this._animating ? JUMP_TAIL : 0;
      const ty = this.surface.textH * tail;
      const tx = farY ? 0 : this.surface.textW * tail;
      this._toTop = top;
      this._toLeft = left;
      this._jumpTop = this._top;
      top = this._fromTop = Math.min(top + ty, Math.max(top - ty, this._top));
      left = this._fromLeft = Math.min(left + tx, Math.max(left - tx, this._left));
      this._cut = true;
      this._animMs = JUMP_MS;
      // Starts on the next frame's clock.
      this._animStart = -1;
    }
    this._top = top;
    this._left = left;
    // A programmatic scroll ends any trackpad motion: nothing is caught up after it.
    this._owedX = this._owedY = 0;
    this._inputRun = 0;
    this._unsnapped = false;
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
    const top = (this.surface.textY + this.rowOfLine(line) * m.lineH - this._top) / m.dpr;
    return { left, top, bottom: top + m.lineH / m.dpr };
  }

  /** Document position at viewport coordinates (CSS px, relative to `dom`). */
  posAtCoords(coords: { x: number; y: number }): number {
    const m = this.metrics;
    const doc = this.state.doc;
    const yDev = coords.y * m.dpr - this.surface.textY + this._top;
    const line = Math.max(0, Math.min(doc.lineCount - 1, this.lineAtRow(Math.max(0, Math.floor(yDev / m.lineH)))));
    const xDev = coords.x * m.dpr - this.surface.textX + this._left;
    const col = Math.max(0, Math.round(xDev / m.cellW));
    return posAtCellColumn(doc, line, col, this.state.tabSize);
  }

  /**
   * Adds a listener; returns a function that removes it. `contextmenu` listeners get the position
   * and the native event (call `preventDefault()` on it to replace the browser menu).
   */
  on(type: ViewEvent, fn: ViewListener): () => void;
  on(type: 'contextmenu', fn: ContextMenuListener): () => void;
  on(type: ViewEvent | 'contextmenu', fn: ViewListener | ContextMenuListener): () => void {
    const list = this._listeners[type] as (ViewListener | ContextMenuListener)[];
    list.push(fn);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  /**
   * @cold Keeps frames coming until `release()` (plan §7.5.4), for passes that animate. Holds are
   * counted per id and listed in `stats.activeHolds`; a hidden or off-screen view still pauses.
   */
  holdFrames(id: string): FrameHold {
    const holds = this.stats.holds;
    holds.set(id, (holds.get(id) ?? 0) + 1);
    this._holdCount++;
    this._holdWarned = false;
    this._holdQuietSince = this.scheduler.host.now();
    this.scheduler.request(this);
    let held = true;
    return {
      id,
      release: () => {
        if (!held) return;
        held = false;
        const n = (holds.get(id) ?? 1) - 1;
        if (n > 0) holds.set(id, n);
        else holds.delete(id);
        this._holdCount--;
      },
    };
  }

  /** The per-frame values GPU passes read (§7.5.3), filled while the configuration has passes. */
  get frameInfo(): FrameInfo {
    return this._frame;
  }

  /** The value of a view plugin in this view, or null when it isn't configured or failed. */
  plugin<V extends PluginValue>(plugin: ViewPlugin<V>): V | null {
    for (let i = 0; i < this._plugins.length; i++) if (this._plugins[i]!.plugin === (plugin as unknown)) return this._plugins[i]!.value as V | null;
    return null;
  }

  /** Render layers (§8.2) changed outside a transaction: rebuild the rectangles next frame. */
  requestLayers(): void {
    this._dirty.front.flags |= DIRTY_SELECTION;
    this.scheduler.request(this);
  }

  /** First and last line in the text area (the last may be partly visible). */
  get visibleLines(): { readonly from: number; readonly to: number } {
    const top = this.surface.topLine;
    return { from: this.lineAtRow(top), to: Math.min(this.state.doc.lineCount - 1, this.lineAtRow(top + this.visibleLineCount)) };
  }

  /** Errors of disabled render passes, by pass id. */
  get passErrors(): ReadonlyMap<string, string> {
    return this._graph?.errors ?? EMPTY_ERRORS;
  }

  /** @cold Called by the frame graph when a pass is disabled after an error. */
  _passFailed(id: string, message: string): void {
    if (this.state.facet(exceptionSink).length > 0) logException(this.state, new Error(message), `pass:${id}`);
    this._passEmit('passerror', id);
    this.scheduler.request(this);
  }

  /** @cold Called by the frame graph for pass events. */
  _passEmit(type: Exclude<ViewEvent, 'scroll' | 'theme'>, id: string): void {
    this.passEvent = id;
    const list = this._listeners[type];
    for (let i = 0; i < list.length; i++) list[i]!(this);
  }

  /** @cold A Surface on the current Device, wired to this view. */
  private _newSurface(canvas: HTMLCanvasElement): Surface {
    const s = new Surface(this.device, canvas, this.metrics, this.stats.counters);
    s.background = this._theme.background;
    s.gamma = this._theme.gamma;
    s.onInvalidate = () => {
      this._dirty.front.flags |= DIRTY_ALL | DIRTY_SIZE | DIRTY_SCROLLBARS;
      this.scheduler.request(this);
    };
    s.onRestored = () => {
      this._passEmit('contextrestored', '');
      s.onInvalidate!();
    };
    s.onLost = () => {
      this._passEmit('contextlost', '');
      const d = this.device as GpuDevice;
      const factory = this.state.facet(canvas2dRenderer);
      if (d.failed && factory !== null) this._fallBack((d.fallback ??= factory({ shared: d.shared }))._room());
    };
    return s;
  }

  /**
   * @cold Repeated context losses (§7.6.4): moves to the Canvas2D renderer. A private canvas has a
   * WebGL context for good, so it is replaced; shared 'copy' Surfaces already draw into a 2D one.
   */
  private _fallBack(device: RenderDevice): void {
    const old = this.surface;
    let canvas = this.canvas;
    if (!old.device.shared) {
      canvas = document.createElement('canvas');
      canvas.style.cssText = old.canvas.style.cssText;
      old.canvas.replaceWith(canvas);
    }
    this._dropGraph();
    old.destroy();
    const self = this as { device: RenderDevice; surface: Surface; canvas: HTMLCanvasElement; capabilities: { gpuPasses: boolean } };
    self.device = device;
    self.canvas = canvas;
    self.capabilities = { gpuPasses: false };
    (this as { _budget: FrameBudgetGroup })._budget = device;
    (self.surface = this._newSurface(canvas)).onInvalidate!();
  }

  /** Asks for a frame (for example after changing something the view reads). */
  requestFrame(): void {
    this.scheduler.request(this);
  }

  /** Shows or hides the stats overlay (per-stage frame timings and counters). */
  setStatsOverlay(on: boolean): void {
    const make = this.state.facet(statsOverlayView);
    if (on && !this._overlay && make) this._overlay = make(this.dom, this.stats);
    else if (!on && this._overlay) {
      this._overlay.destroy();
      this._overlay = null;
    }
  }

  /** The theme colors (CSS hex), for DOM that plugins draw (panels, tooltips). */
  get theme(): Readonly<Theme> {
    return this._themeShown;
  }

  /** Changes the theme colors. */
  setTheme(theme: Partial<Theme>): void {
    this._themeSpec = { ...lightTheme, ...theme };
    this._applyTheme();
  }

  /** @cold The theme, or the system colors while `forced-colors` is active (§15). */
  private _applyTheme(): void {
    const forced = this._forced?.matches === true;
    this._themeShown = forced ? { ...this._themeSpec, ...systemColors(this.dom) } : this._themeSpec;
    this._theme = resolveTheme(this._themeShown);
    this._gutterLines = -1;
    for (const f of this._listeners.theme) f(this);
    this._fillPalette();
    this.surface.background = this._theme.background;
    this.surface.gamma = this._theme.gamma;
    this._dirty.front.flags |= DIRTY_ALL | DIRTY_SCROLLBARS;
    this.scheduler.request(this);
  }

  /** @cold */
  private _fillPalette(): void {
    const t = this._theme;
    const p = this._palette;
    p[PAL_THUMB] = t.scrollbarThumb;
    p[PAL_THUMB_ACTIVE] = t.scrollbarThumbActive;
    p[PAL_SELECTION] = t.selection;
    p[PAL_SELECTION_INACTIVE] = t.selectionInactive;
    p[PAL_CARET] = t.caret;
    p[PAL_COMPOSITION] = t.composition;
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._blinkTimer !== 0) this.scheduler.host.clearTimer(this._blinkTimer);
    this.scheduler.unregister(this);
    for (const f of this._cleanup) f();
    this.setStatsOverlay(false);
    for (let i = this._plugins.length - 1; i >= 0; i--) this._destroyPlugin(this._plugins[i]!);
    this._plugins = [];
    const device = this.device;
    this._dropGraph();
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

  /** @cold Declares the core context keys; returns their slots in `CTX_*` order. */
  private _declareContext(): Int32Array {
    const c = this.context;
    const slots = new Int32Array(CTX_KEYS.length);
    for (let i = 0; i < CTX_KEYS.length; i++) {
      const [name, type, description] = CTX_KEYS[i]!;
      slots[i] = c.declare(name, type, description);
    }
    const platform = detectPlatform();
    c.setSlot(slots[CTX_IS_MAC]!, platform === 'mac');
    c.setSlot(slots[CTX_IS_WINDOWS]!, platform === 'windows');
    c.setSlot(slots[CTX_IS_LINUX]!, platform === 'linux');
    return slots;
  }

  /** @cold Recomputes the core and plugin context keys. */
  private _refreshContext(): void {
    const c = this.context;
    c._stale = false;
    const k = this._ctxSlots;
    const state = this.state;
    const sel = state.selection;
    let hasSelection = false;
    for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i)) hasSelection = true;
    const focus = this._input.focused;
    c.setSlot(k[CTX_EDITOR_FOCUS]!, focus);
    c.setSlot(k[CTX_EDITOR_TEXT_FOCUS]!, focus);
    c.setSlot(k[CTX_READ_ONLY]!, state.readOnly);
    c.setSlot(k[CTX_COMPOSING]!, this._input.composing);
    c.setSlot(k[CTX_HAS_SELECTION]!, hasSelection);
    c.setSlot(k[CTX_HAS_MULTIPLE_SELECTIONS]!, sel.count > 1);
    c.setSlot(k[CTX_CURSOR_COUNT]!, sel.count);
    c.setSlot(k[CTX_CAN_UNDO]!, !state.readOnly && undoDepth(state) > 0);
    c.setSlot(k[CTX_CAN_REDO]!, !state.readOnly && redoDepth(state) > 0);
    const specs = state.facet(contextKey);
    if (specs !== this._ctxPluginSpecs) {
      this._ctxPluginSpecs = specs;
      this._ctxPlugins = specs.map((spec) => ({ slot: c.declare(spec.name, spec.type, spec.description ?? ''), compute: spec.compute }));
    }
    const plugins = this._ctxPlugins;
    for (let i = 0; i < plugins.length; i++) {
      const p = plugins[i]!;
      c.setSlot(p.slot, p.compute(this) as boolean | number | string);
    }
  }

  /** @internal Focus moved into or out of the input element. */
  _focusChanged(focus: boolean): void {
    this._focused = focus;
    this._blinkReset = true;
    this._dirty.front.flags |= DIRTY_SELECTION;
    this.scheduler.request(this);
    this._afterUpdate();
  }

  /** @internal The composition started, changed or ended. */
  _compositionChanged(): void {
    this._dirty.front.flags |= DIRTY_SELECTION;
    this.scheduler.request(this);
    this._afterUpdate();
  }

  /** @internal The drop caret or touch handles changed. */
  _markSelection(): void {
    this._dirty.front.flags |= DIRTY_SELECTION;
    this.scheduler.request(this);
  }

  /** @internal */
  _emitContextMenu(info: ContextMenuInfo): void {
    const list = this._listeners.contextmenu;
    for (let i = 0; i < list.length; i++) list[i]!(this, info);
  }

  /** @cold */
  private _onWheel(e: WheelEvent): void {
    if (e.ctrlKey) {
      if (!this._wheelZoom) return;
      e.preventDefault();
      // Pinch sends small deltas: zoom one step per 50 px; a notched wheel steps per notch.
      this._zoomAcc += e.deltaMode === 0 ? e.deltaY : e.deltaY * 50;
      const steps = (this._zoomAcc / 50) | 0;
      if (steps !== 0) {
        this._zoomAcc -= steps * 50;
        this.setFontSize(this.fontSize - steps);
      }
      return;
    }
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
    // During an animated jump the vertical thumb glides the whole way while the text cuts and eases its end.
    const e = this._jumpE;
    if (axis === DRAG_V) {
      const track = s.height - (this._maxLeft() > 0 ? sb : 0);
      thumbGeometry(track, s.textH, this._contentH(), e < 0 ? this._top : this._jumpTop + (this._toTop - this._jumpTop) * e, minThumb);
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

  /** Font size in CSS px. */
  get fontSize(): number {
    return this._font.size ?? 14;
  }

  /** @cold Changes the font size (zoom), clamped to 6–72 px; the scroll position keeps its line. */
  setFontSize(size: number): void {
    const next = Math.max(6, Math.min(72, Math.round(size)));
    if (next === this.fontSize) return;
    this._font.size = next;
    this._remeasure();
  }

  /** @cold The font size the view was created with (`zoomReset`). */
  get baseFontSize(): number {
    return this._baseSize;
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
    return this._rowCount() * this.metrics.lineH;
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
    if (this.state.config !== this._extConfig) this._syncExtensions(d);
    if (this._plugins.length > 0) this._runPlugins(d);
    if (this._gutters.length > 0) this._checkGutters(d);
    this._checkHidden(d, time);
    this._collectDecorations(d);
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

    if (this.state.config !== this._passConfig) this._syncPasses();
    const g = this._graph;
    if (g !== null && !this.device.lost) {
      this._fillFrame(time);
      if (d.flags !== 0 || dirtyRows > 0 || c[C_GLYPHS_RASTERIZED]! > 0 || c[C_UPLOAD_ATLAS]! > 0 || this.surface.restored) g.sceneValid = false;
      g.prepare();
    }
    this.device.render(this.surface);
    this.device.frame++;
    st.mark(STAGE_DRAW);

    c[C_INSTANCES] = this.surface.streams.top;
    c[C_TARGETS_ALIVE] = g === null ? 0 : g.targetsAlive;
    c[C_ACTIVE_HOLDS] = this._holdCount;
    c[C_IDLE_SLICES] = this.scheduler.idleSlices - this._lastIdleSlices;
    this._lastIdleSlices = this.scheduler.idleSlices;
    c[C_MAX_SLICE_MS] = this.scheduler.maxSliceMs;
    if (this._input.dirty) this._input.flush();
    if (this._scrolled) {
      this._scrolled = false;
      const list = this._listeners.scroll;
      for (let i = 0; i < list.length; i++) list[i]!(this);
    }
    st.mark(STAGE_DOM);
    if (__BENCH__ && marks) performance.measure('glyphpad.frame', STAGE_NAMES[STAGE_SAMPLE]!);

    if (st.end()) this._passEmit('budgetexceeded', '');
    if (g !== null && g.overBudget !== '') this._passEmit('budgetexceeded', g.overBudget);
    if (__DEV__ && this._holdCount > 0) this._watchHolds(time, d.flags !== 0 || (g !== null && g.any));
    if (atlas.overflow) {
      atlas.reset();
      this.scheduler.request(this);
    } else if (atlas.pending > 0 || this._animating || this.surface.restored || this._holdCount > 0 || (g !== null && g.pending)) {
      this.surface.restored = false;
      this.scheduler.request(this);
    } else if (g !== null && g.slotCount === 0 && g.targetsAlive === 0) {
      this._dropGraph();
    }
    if (this._deferred.length > 0) this._flushDeferred();
  }

  /** @cold The configuration changed: the frame graph takes its passes (§7.5.5). */
  private _syncPasses(): void {
    this._passConfig = this.state.config;
    const gpu = frameGraphModule();
    if (gpu === null) return;
    const specs = this.state.facet(gpu.facet);
    if (specs.length === 0 && this._graph === null) return;
    if (this._graph === null) {
      // A Canvas2D device only reaches the graph's 2D path (capabilities.gpuPasses is false).
      this._graph = gpu.create(this.device as GpuDevice, this.surface, this, this._frame);
      this.surface.graph = this._graph;
      this.stats._graph = this._graph;
      this._prevFrame = -1;
    }
    // With no passes left the graph stays until its post targets are released (2 s), so toggling
    // an effect doesn't reallocate them; then the view drops it and is back to the direct path.
    this._graph.sync(specs);
  }

  /** @cold */
  private _dropGraph(): void {
    this._graph?.destroy();
    this._graph = null;
    this.surface.graph = null;
    this.stats._graph = null;
  }

  /** @hot Stage 7: FrameInfo for the passes (§7.5.3). Scroll values in CSS px, velocity in px/s. */
  private _fillFrame(time: number): void {
    const f = this._frame;
    const s = this.surface;
    const m = this.metrics;
    const sx = this._left / m.dpr;
    const sy = this._top / m.dpr;
    if (this._prevFrame < 0) {
      if (this._born < 0) this._born = time;
      this._prevFrame = time - FRAME_MS;
      this._prevScrollX = sx;
      this._prevScrollY = sy;
    }
    const dt = time - this._prevFrame;
    const v = f.scrollVelocity;
    const gap = dt <= 0 || dt > VELOCITY_GAP_MS;
    const step = gap ? FRAME_MS : dt;
    if (gap) v[0] = v[1] = 0;
    if (this._cut || this._jumpE >= 0) {
      // A scroll jump, its cut and its eased end (to its last frame), isn't motion: passes such as
      // motion blur stay off for cmd+up/down, page keys and go-to-line.
      this._cut = false;
      this._prevScrollX = sx;
      this._prevScrollY = sy;
      v[0] = v[1] = 0;
    }
    let dx = sx - this._prevScrollX;
    let dy = sy - this._prevScrollY;
    const a = 1 - Math.exp(-step / VELOCITY_TAU_MS);
    let vx = v[0]! + ((dx * 1000) / step - v[0]!) * a;
    let vy = v[1]! + ((dy * 1000) / step - v[1]!) * a;
    // The average only approaches 0; below 1 px/s it is 0, so passes gated on it switch off.
    if (vx > -1 && vx < 1) vx = 0;
    if (vy > -1 && vy < 1) vy = 0;
    const deltaTime = step > 100 ? 0.1 : step / 1000;
    if (__BENCH__ && this._velocityPin[0] === 1) {
      // A pinned velocity is steady motion: this frame moved velocity × deltaTime.
      vx = this._velocityPin[1]!;
      vy = this._velocityPin[2]!;
      dx = vx * deltaTime;
      dy = vy * deltaTime;
    }
    v[0] = vx;
    v[1] = vy;
    f.scroll[0] = sx;
    f.scroll[1] = sy;
    f.scrollDelta[0] = dx;
    f.scrollDelta[1] = dy;
    this._prevFrame = time;
    this._prevScrollX = sx;
    this._prevScrollY = sy;
    f.time = (time - this._born) / 1000;
    f.deltaTime = deltaTime;
    f.frameIndex++;
    f.dpr = m.dpr;
    f.lineHeight = m.lineH;
    f.focused = this._focused;
    f.reducedMotion = this._reducedMotion;
    f.viewport[0] = this._cssW;
    f.viewport[1] = this._cssH;
    f.viewportDevice[0] = s.width;
    f.viewportDevice[1] = s.height;
    f.textRect[0] = s.textX;
    f.textRect[1] = s.textY;
    f.textRect[2] = s.textW;
    f.textRect[3] = s.textH;
    f.cellSize[0] = m.cellW;
    f.cellSize[1] = m.lineH;
    const sel = this.state.selection;
    if (this._selFor !== sel || this._selDoc !== this.state.doc) this._cacheSelection();
    const o = sel.main * 6;
    f.mainCursor[0] = s.textX + (this._selGeo[o + 5]! - s.leftCol) * m.cellW - s.fracX;
    f.mainCursor[1] = s.textY + (this.rowOfLine(this._selGeo[o + 4]!) - s.topLine) * m.lineH - s.fracY;
    f.setColor(FRAME_BG, this._theme.background);
    f.setColor(FRAME_FG, this._theme.foreground);
  }

  /** @cold Dev builds: a hold with nothing changing on screen for 30 s is probably a leak (§7.5.4). */
  private _watchHolds(time: number, visible: boolean): void {
    if (visible || this._holdWarned) {
      if (visible) this._holdQuietSince = time;
      return;
    }
    if (time - this._holdQuietSince < HOLD_WARN_MS) return;
    this._holdWarned = true;
    console.warn(`glyphpad: frames held for ${HOLD_WARN_MS / 1000} s with no visible change by: ${this.stats.activeHolds.join(', ')}`);
  }

  /** @hot Stage 0: sizes, wheel, smooth-scroll animation and thumb drags become one scroll update. */
  private _sample(time: number): void {
    const d = this._dirty.front;
    if ((d.flags & DIRTY_SIZE) !== 0) this._applySize();
    this._samplePrecise(time);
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
        this._animMs = SMOOTH_MS;
        this._animating = true;
      }
      this._wheelX = this._wheelY = this._wheelSmoothX = this._wheelSmoothY = 0;
    }
    this._lastSample = time;
    if (this._animating) {
      // A jump starts one frame back, so its first frame already moves (as the wheel's does).
      if (this._animStart === -1) this._animStart = time - FRAME_MS;
      const k = (time - this._animStart) / this._animMs;
      const e = easeOut(k);
      this._top = this._fromTop + (this._toTop - this._fromTop) * e;
      this._left = this._fromLeft + (this._toLeft - this._fromLeft) * e;
      if (k >= 1) this._animating = false;
      // Kept on the jump's last frame (e = 1) too, so that frame's step isn't motion either.
      this._jumpE = this._animMs === JUMP_MS ? e : -1;
    } else this._jumpE = -1;
    if (this._mouse.active) this._mouse.sample(time);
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
    this._sampleBlink(time);
    const m = this.metrics;
    // `| 0` keeps these int32 in optimized code: a double passed to a call that isn't inlined is boxed.
    // At rest the offset is a whole device px; smoothed or animated motion draws at the exact
    // position, and the glyph shader antialiases the fraction.
    const exact = this._exact || this._animating;
    let topLine = Math.floor(this._top / m.lineH) | 0;
    let fracY = exact ? this._top - topLine * m.lineH : Math.round(this._top - topLine * m.lineH) | 0;
    if (fracY >= m.lineH) {
      topLine++;
      fracY -= m.lineH;
    }
    let leftCol = Math.floor(this._left / m.cellW) | 0;
    let fracX = exact ? this._left - leftCol * m.cellW : Math.round(this._left - leftCol * m.cellW) | 0;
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

  /**
   * @hot Precise (trackpad) wheel input, smoothed once the gesture is steady (see SMOOTH_RUN). Takes
   * `_wheelX/Y` and moves the scroll position itself; a gesture's first frames, single events,
   * thumb drags and running animations keep the 1:1 path in `_sample`.
   */
  private _samplePrecise(time: number): void {
    this._exact = false;
    const input = this._wheelPending && (this._wheelX !== 0 || this._wheelY !== 0);
    if (this._animating || this._drag !== 0) {
      this._owedX = this._owedY = 0;
      this._inputRun = 0;
      this._unsnapped = false;
      return;
    }
    const sinceInput = time - this._inputFrame;
    if (!input && this._owedX === 0 && this._owedY === 0 && !this._unsnapped) return;
    const dt = time - this._lastSample;
    const gotX = this._wheelX;
    const gotY = this._wheelY;
    if (input) {
      // A reversal starts over: the old speed points the wrong way.
      const reversed = this._wheelX * this._velX < 0 || this._wheelY * this._velY < 0;
      if (reversed) this._inputRun = 0;
      const steadyInput = !reversed && sinceInput > 0 && sinceInput <= GESTURE_MS;
      const span = steadyInput ? sinceInput : FRAME_MS;
      // Whole-pixel rounding is most of a small delta and little of a large one: average slow input
      // over more frames, so the tail of a flick slows evenly and a fast one keeps up.
      const size = Math.abs(this._wheelX) + Math.abs(this._wheelY);
      const alpha = VEL_ALPHA + (1 - VEL_ALPHA) * Math.min(1, size / VEL_FAST_PX);
      this._velX = steadyInput ? this._velX + (this._wheelX / span - this._velX) * alpha : this._wheelX / span;
      this._velY = steadyInput ? this._velY + (this._wheelY / span - this._velY) * alpha : this._wheelY / span;
      this._owedX += this._wheelX;
      this._owedY += this._wheelY;
      this._wheelX = this._wheelY = 0;
      this._inputRun = !reversed && (sinceInput <= RUN_GAP_MS || (this._inputRun >= SMOOTH_RUN && sinceInput <= GESTURE_MS)) ? this._inputRun + 1 : 1;
      this._inputFrame = time;
    }
    const recent = time - this._inputFrame <= INPUT_GAP_MS;
    const smooth = this._inputRun >= SMOOTH_RUN && dt > 0 && dt <= INPUT_GAP_MS;
    let sx = this._owedX;
    let sy = this._owedY;
    if (smooth) {
      // 0: moving (an event this frame, or one late); 2: the input stopped, settle.
      const mode = input || recent ? 0 : 2;
      sx = this._step(this._owedX, gotX, this._velX * dt, mode, this._dirX);
      sy = this._step(this._owedY, gotY, this._velY * dt, mode, this._dirY);
    }
    const wantTop = this._top + sy;
    const wantLeft = this._left + sx;
    const top = this._clampTop(wantTop);
    const left = this._clampLeft(wantLeft);
    // Past an edge, or once the input has stopped with the scroll ahead of it, nothing more is owed.
    const settled = smooth && !input && !recent;
    const over = time - this._inputFrame > GESTURE_MS;
    this._owedY = top !== wantTop || (settled && sy === 0) ? 0 : this._owedY - sy;
    this._owedX = left !== wantLeft || (settled && sx === 0) ? 0 : this._owedX - sx;
    if (sy !== 0) this._dirY = sy > 0 ? 1 : -1;
    if (sx !== 0) this._dirX = sx > 0 ? 1 : -1;
    this._top = top;
    this._left = left;
    if (!smooth) return;
    if (!over || this._owedX !== 0 || this._owedY !== 0) {
      this._exact = true;
      this._unsnapped = true;
      this.scheduler.request(this);
    } else {
      // Settled: ease onward (never back) to a whole device pixel, so the text at rest is crisp.
      const ty = this._clampTop(this._dirY < 0 ? Math.floor(this._top) : Math.ceil(this._top));
      const tx = this._clampLeft(this._dirX < 0 ? Math.floor(this._left) : Math.ceil(this._left));
      if (ty !== this._top || tx !== this._left) {
        this._owedY = ty - this._top;
        this._owedX = tx - this._left;
        this._exact = true;
        this.scheduler.request(this);
      } else this._unsnapped = false;
    }
  }

  /**
   * @hot One axis's step (`mode` as in `_samplePrecise`; `got`: this frame's input). Fast motion is
   * 1:1, with late-event frames filled at the smoothed speed; slow motion (under SLOW_PX a frame),
   * where whole-pixel deltas are most of each step, follows the smoothed speed. Between SLOW_PX and
   * twice that, the two blend, so the switch makes no step of its own.
   */
  private _step(owed: number, got: number, expect: number, mode: number, dir: number): number {
    if (mode === 2) {
      if (owed * dir <= 0) return 0;
      return Math.abs(owed) < SETTLE_PX ? owed : owed * CATCH_UP;
    }
    const fwd = expect > 0 ? 1 : expect < 0 ? -1 : dir;
    const speed = Math.abs(expect);
    const w = speed <= SLOW_PX ? 0 : speed >= 2 * SLOW_PX ? 1 : speed / SLOW_PX - 1;
    // Fast: everything owed, but at least half of this frame's input when the scroll is ahead; a
    // frame with no event moves at the smoothed speed, up to FILL_FRAMES frames ahead of the input.
    let fast = 0;
    if (w > 0) {
      if (got !== 0) fast = owed * fwd > got * fwd * 0.5 ? owed : got * 0.5;
      else fast = (expect - owed) * fwd <= FILL_FRAMES * speed + MAX_BEHIND ? expect : 0;
      if (w === 1) return fast;
    }
    // Slow: the smoothed speed, nudged toward what is owed, so the whole-pixel noise averages out;
    // at most MAX_BEHIND behind the input and SLOW_LEAD frames of motion (or MAX_BEHIND) ahead.
    let slow = expect + owed * CATCH_UP;
    if ((owed - slow) * fwd > MAX_BEHIND) slow = owed - MAX_BEHIND * fwd;
    const lead = Math.max(MAX_BEHIND, SLOW_LEAD * speed);
    if ((slow - owed) * fwd > lead) slow = owed + lead * fwd;
    // Never a step back against the motion: a scroll ahead of the input slows down for it instead.
    if (slow * fwd < 0) slow = 0;
    if (got !== 0 && slow * fwd < got * fwd * 0.25) slow = got * 0.25;
    return w === 0 ? slow : slow + (fast - slow) * w;
  }

  /** @hot Caret blink, driven by the frame clock (so lockstep tests see it deterministically). */
  private _sampleBlink(time: number): void {
    if (this._blinkReset) {
      this._blinkReset = false;
      this._blinkStart = time;
    }
    const period = this._blinkMs;
    let on = this._focused;
    if (on && period > 0) {
      const phase = (time - this._blinkStart) % (2 * period);
      on = phase < period;
      if (this._blinkTimer === 0) this._blinkTimer = this.scheduler.host.setTimer(this._blinkWake, Math.max(16, period - (phase % period)) | 0);
    }
    if (on !== this._caretOn) {
      this._caretOn = on;
      this._dirty.front.flags |= DIRTY_SELECTION;
    }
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
    const pad = Math.round(this._padCss * m.dpr);
    const gutterW = this._gutterCols > 0 ? Math.round(this._gutterCols * m.cellW) + pad : 0;
    s.gutterX = gutterW > 0 ? pad : -1;
    s.textX = gutterW + pad;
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
        this._rowDoc[s] = line;
        if (this._hidN > 0) rows.flags[s] = rows.flags[s]! | ROW_DIRTY;
        else if (line !== rows.line[s]) {
          rows.line[s] = line;
          rows.flags[s] = rows.flags[s]! | ROW_TEXEL_DIRTY;
        }
        this._rowTo[s] = cs.mapPos(to, 1);
      }
      this._longLines.mapChanges(cs, after);
      this._lineTable.applyChanges(cs, before);
      const we = this._widthEnd;
      this._widthEnd = we >= before.lineCount ? (we === WIDTH_ALL ? WIDTH_ALL : after.lineCount) : after.lineNumberAt(cs.mapPos(before.lineStart(we), 1));
      // So do the longest line's index and the scan's end (lines inserted or deleted above them).
      const ml = this._maxLine;
      if (ml >= 0) this._maxLine = ml < before.lineCount ? after.lineNumberAt(cs.mapPos(before.lineStart(ml), 1)) : -1;
      this._markDoc = after;
      cs.iterChanges(this._markChanged);
    }
    rows.rebuildWindow();
    d.flags |= DIRTY_SCROLLBARS;
  }

  /** Line end offsets of row slots when laid out (parallel to the row table). */
  private _rowTo = new Int32Array(128);
  /** Document line of each row slot (the row table's `line` is the visual row). */
  private _rowDoc = new Int32Array(128);

  // Hidden lines (§9.3, folding): visual rows skip them. `_hid` holds sorted, merged inclusive line
  // ranges as pairs, and `_hidBefore[i]` the hidden lines in the ranges before range i.
  private _hidIn: readonly (readonly number[])[] = [];
  private _hid = new Int32Array(16);
  private _hidBefore = new Int32Array(9);
  private _hidN = 0;

  /** @hot Visual row of `line`; a hidden line gets the row of the next visible line. */
  rowOfLine(line: number): number {
    const n = this._hidN;
    if (n === 0) return line;
    const h = this._hid;
    // Ranges starting at or before `line`.
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (h[mid * 2]! <= line) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return line;
    const end = h[lo * 2 - 1]!;
    const before = this._hidBefore[lo - 1]!;
    if (line <= end) return h[lo * 2 - 2]! - before;
    return line - before - (end - h[lo * 2 - 2]! + 1);
  }

  /** @hot Document line shown at visual row `row`. */
  lineAtRow(row: number): number {
    const n = this._hidN;
    if (n === 0) return row;
    const h = this._hid;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (h[mid * 2]! - this._hidBefore[mid]! <= row) lo = mid + 1;
      else hi = mid;
    }
    return row + this._hidBefore[lo]!;
  }

  /** @hot Whether `line` is hidden. */
  private _isHidden(line: number): boolean {
    return this._hidN > 0 && this.rowOfLine(line) === this.rowOfLine(line + 1);
  }

  /** @hot Total visual rows. */
  private _rowCount(): number {
    return this.state.doc.lineCount - this._hidBefore[this._hidN]!;
  }

  /** @hot Applies a changed `hiddenLines` facet, keeping the top line in place. */
  private _checkHidden(d: DirtySet, time: number): void {
    const v = this.state.facet(hiddenLines);
    if (v === this._hidIn) return;
    this._hidIn = v;
    const m = this.metrics;
    const topRow = this.surface.topLine;
    const topLine = this.lineAtRow(topRow);
    const frac = this._top - topRow * m.lineH;
    this._setHidden(v);
    this._top = this.rowOfLine(topLine) * m.lineH + frac;
    this._animating = false;
    this.surface.rows.invalidateAll();
    d.flags |= DIRTY_ALL | DIRTY_SCROLLBARS | DIRTY_SELECTION;
    this._sample(time);
  }

  /** @cold Sorts and merges the facet's ranges into `_hid`. */
  private _setHidden(v: readonly (readonly number[])[]): void {
    const last = this.state.doc.lineCount - 1;
    // mem-allow: cold, runs when folds change
    const pairs: number[][] = [];
    for (const arr of v) {
      for (let i = 0; i + 1 < arr.length; i += 2) {
        const a = Math.max(0, arr[i]!);
        const b = Math.min(last, arr[i + 1]!);
        // mem-allow: cold
        if (b >= a) pairs.push([a, b]);
      }
    }
    pairs.sort((x, y) => x[0]! - y[0]!);
    if (this._hid.length < pairs.length * 2) {
      this._hid = new Int32Array(pairs.length * 2);
      this._hidBefore = new Int32Array(pairs.length + 1);
    }
    const h = this._hid;
    let n = 0;
    for (const [a, b] of pairs) {
      if (n > 0 && a! <= h[n * 2 - 1]! + 1) {
        if (b! > h[n * 2 - 1]!) h[n * 2 - 1] = b!;
      } else {
        h[n * 2] = a!;
        h[n * 2 + 1] = b!;
        n++;
      }
    }
    let before = 0;
    for (let i = 0; i < n; i++) {
      this._hidBefore[i] = before;
      before += h[i * 2 + 1]! - h[i * 2]! + 1;
    }
    this._hidBefore[n] = before;
    this._hidN = n;
  }

  /** @hot Change visitor: lines in [fromB, toB] of the new document need their width again. */
  _markLinesChanged(fromB: number, toB: number): void {
    // The document right after this change set: with several transactions in one frame, positions
    // of an earlier one don't index the final document.
    const doc = this._markDoc ?? this.state.doc;
    const a = doc.lineNumberAt(Math.min(fromB, doc.length));
    const b = doc.lineNumberAt(Math.min(toB, doc.length));
    for (let l = a; l <= b && l < this._lineTable.lineCount; l++) {
      if (l === this._maxLine) {
        // Editing the longest line: measure it now. Only when it got shorter can another line be the
        // longest, which takes a full rescan (typing at the end of the longest line used to rescan
        // the whole document on every keystroke).
        const from = doc.lineStart(l);
        const to = doc.lineEnd(l);
        const cols = to - from <= LONG_LINE ? lineColumns(doc, from, to, this.state.tabSize) : -1;
        if (cols >= this._maxCols) {
          if (cols > this._maxCols) this._widthsChanged = true;
          this._maxCols = cols;
          this._widths.set(l, cols);
          continue;
        }
        this._maxStale();
      }
      this._widths.set(l, WIDTH_UNKNOWN);
    }
    if (a < this._widthLine) this._widthLine = a;
    if (b + 1 > this._widthEnd) this._widthEnd = b + 1;
    this.scheduler.requestIdle(this);
  }

  /** @hot The longest line changed: rescan every width at idle. */
  private _maxStale(): void {
    this._maxCols = 0;
    this._maxLine = -1;
    this._widthLine = 0;
    this._widthEnd = WIDTH_ALL;
  }

  // --- Extensions -------------------------------------------------------------------------------

  /** @cold The configuration changed: plugins, DOM handler types, gutters and render layers follow it. */
  private _syncExtensions(d: DirtySet): void {
    const state = this.state;
    this._extConfig = state.config;
    const specs = state.facet(viewPlugin);
    if (specs !== this._pluginSpecs) {
      const old = this._plugins.slice();
      const next: { readonly plugin: ViewPlugin; value: PluginValue | null }[] = [];
      if (old.length === 0) this._pu.startState = state;
      this._updating = true;
      for (const plugin of specs) {
        const i = old.findIndex((p) => p.plugin === plugin);
        if (i >= 0) {
          next.push(old[i]!);
          old.splice(i, 1);
          continue;
        }
        let value: PluginValue | null = null;
        try {
          value = plugin.create(this);
        } catch (e) {
          logException(state, e, 'ViewPlugin.create');
        }
        next.push({ plugin, value });
      }
      this._updating = false;
      for (let i = old.length - 1; i >= 0; i--) this._destroyPlugin(old[i]!);
      this._plugins = next;
      this._pluginSpecs = specs;
      if (next.length === 0) this._pu.transactions.length = 0;
    }
    for (const h of state.facet(domEventHandlers)) for (const type in h) this._listenDom(type);
    for (const p of this._plugins) {
      const h = p.plugin.spec.eventHandlers;
      if (h) for (const type in h) this._listenDom(type);
    }
    const gs = state.facet(gutters);
    if (gs !== this._gutters) {
      this._gutters = gs;
      this._gutterLines = -1;
      if (gs.length === 0 && this._gutterCols > 0) {
        this._gutterCols = 0;
        this._applySize();
        d.flags |= DIRTY_ALL | DIRTY_SCROLLBARS;
      }
    }
    this._layers = state.facet(renderLayer);
    this._pu.configChanged = true;
    d.flags |= DIRTY_SELECTION;
  }

  /** @cold */
  private _destroyPlugin(p: { readonly plugin: ViewPlugin; value: PluginValue | null }): void {
    const v = p.value;
    p.value = null;
    if (!v?.destroy) return;
    try {
      v.destroy();
    } catch (e) {
      logException(this.state, e, 'ViewPlugin.destroy');
    }
  }

  /** @hot Stage 2: plugin updates with everything since the previous frame (§8.2). */
  private _runPlugins(d: DirtySet): void {
    const u = this._pu;
    const top = this.surface.topLine | 0;
    const end = (top + this.visibleLineCount) | 0;
    const viewport = top !== this._puTop || end !== this._puEnd;
    const focus = this._focused !== this._puFocus;
    const geometry = (d.flags & DIRTY_SIZE) !== 0;
    const trs = u.transactions;
    if (trs.length === 0 && !viewport && !focus && !geometry && !u.configChanged) return;
    let doc = false;
    let sel = false;
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i]!;
      if (tr.docChanged) doc = true;
      if (tr.selectionSet || tr.docChanged) sel = true;
    }
    u.state = this.state;
    u.docChanged = doc;
    u.selectionSet = sel;
    u.viewportChanged = viewport;
    u.focusChanged = focus;
    u.geometryChanged = geometry;
    this._updating = true;
    const plugins = this._plugins;
    for (let i = 0; i < plugins.length; i++) {
      const p = plugins[i]!;
      const v = p.value;
      if (v === null || v.update === undefined) continue;
      try {
        v.update(u);
      } catch (e) {
        logException(this.state, e, 'ViewPlugin.update');
        this._destroyPlugin(p);
      }
    }
    this._mouse.customUpdate(u);
    this._updating = false;
    trs.length = 0;
    u.startState = this.state;
    u.configChanged = false;
    this._puTop = top;
    this._puEnd = end;
    this._puFocus = this._focused;
  }

  /**
   * @cold Transactions dispatched while plugins ran, applied after the frame. One made stale by an
   * earlier one is rebuilt when it changes no text, and dropped with an error when it does.
   */
  private _flushDeferred(): void {
    const list = this._deferred.splice(0);
    for (const tr of list) {
      try {
        if (tr.startState === this.state) this.update(tr);
        else if (!tr.docChanged) {
          this.update(this.state.update({ selection: tr.selectionSet ? tr.selection : undefined, effects: tr.effects, annotations: tr.annotations, scrollIntoView: tr.scrollIntoView, filter: false }));
        } else throw new RangeError('a transaction dispatched during a plugin update was dropped: an earlier one changed the document');
      } catch (e) {
        logException(this.state, e, 'dispatch');
      }
    }
  }

  /** @cold Adds the capture listener for a DOM event type plugins handle. */
  private _listenDom(type: string): void {
    if (this._domTypes.has(type)) return;
    this._domTypes.add(type);
    const fn = (e: Event): void => this._domEvent(e);
    this.dom.addEventListener(type, fn, { capture: true, passive: false });
    this._cleanup.push(() => this.dom.removeEventListener(type, fn, { capture: true }));
  }

  /** @cold */
  private _domEvent(e: Event): void {
    const type = e.type;
    for (const h of this.state.facet(domEventHandlers)) {
      const f = h[type];
      if (f && this._handled(f, null, e)) return;
    }
    for (const p of this._plugins) {
      const f = p.plugin.spec.eventHandlers?.[type];
      if (f && p.value !== null && this._handled(f as DomEventHandler, p.value, e)) return;
    }
  }

  /** @cold */
  private _handled(f: DomEventHandler, self: unknown, e: Event): boolean {
    try {
      if (f.call(self, e, this) !== true) return false;
    } catch (err) {
      logException(this.state, err, `domEventHandler:${e.type}`);
      return false;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    return true;
  }

  /** @cold Typed text from the input layer: true when an `inputHandler` took it (§8.7). */
  _handleInput(from: number, to: number, text: string): boolean {
    const hs = this.state.facet(inputHandler);
    for (let i = 0; i < hs.length; i++) {
      try {
        if (hs[i]!(this, from, to, text)) return true;
      } catch (e) {
        logException(this.state, e, 'inputHandler');
      }
    }
    return false;
  }

  /** @cold The custom drag-selection style for a primary pointer down, if any (§8.7). */
  _selectionStyle(e: PointerEvent): MouseSelectionStyle | null {
    const fs = this.state.facet(mouseSelectionStyle);
    for (let i = 0; i < fs.length; i++) {
      try {
        const st = fs[i]!(this, e);
        if (st) return st;
      } catch (err) {
        logException(this.state, err, 'mouseSelectionStyle');
      }
    }
    return null;
  }

  /** @cold Pointer down in the gutter area at CSS x: true when the gutter under it handled it. */
  _gutterDown(x: number, line: number, e: PointerEvent): boolean {
    const s = this.surface;
    if (s.gutterX < 0) return false;
    const col = Math.floor((x * this.metrics.dpr - s.gutterX) / this.metrics.cellW);
    const gs = this._gutters;
    for (let i = 0; i < gs.length && i < 8; i++) {
      if (col < this._gutterX[i]! || col >= this._gutterX[i + 1]!) continue;
      const g = gs[i]!;
      if (!g.pointerdown) return false;
      try {
        return g.pointerdown(this, line, e) === true;
      } catch (err) {
        logException(this.state, err, `gutter:${g.id}`);
        return false;
      }
    }
    return false;
  }

  /** @hot Gutter widths follow the line count; changed gutter text rebuilds the visible rows (§8.5). */
  private _checkGutters(d: DirtySet): void {
    const state = this.state;
    const lines = state.doc.lineCount;
    let rebuild = false;
    if (lines !== this._gutterLines) {
      if (this._gutterDeps && this._gutterLines >= 0) rebuild = true;
      const relayout = this._gutterLines < 0;
      this._gutterLines = lines;
      if (this._layoutGutters() || relayout) {
        this._applySize();
        d.flags |= DIRTY_ALL | DIRTY_SCROLLBARS;
      }
    }
    const prev = this._gutterState;
    if (prev !== state) {
      this._gutterState = state;
      const gs = this._gutters;
      // A gutter that just joined the configuration has nothing to compare `prev` with.
      if (prev !== null && prev.facet(gutters) !== state.facet(gutters)) rebuild = true;
      else if (prev !== null) {
        for (let i = 0; i < gs.length && !rebuild; i++) {
          const g = gs[i]!;
          if (g.changed === undefined) continue;
          try {
            rebuild = g.changed(state, prev);
          } catch (e) {
            // mem-allow: error path
            logException(state, e, `gutter:${g.id}`);
          }
        }
      }
    }
    if (rebuild) this.surface.rows.invalidateAll();
  }

  /** @cold Gutter columns and colors; true when the total width changed. */
  private _layoutGutters(): boolean {
    const gs = this._gutters;
    const count = Math.min(gs.length, 8);
    let x = 0;
    let deps = false;
    for (let i = 0; i < count; i++) {
      const g = gs[i]!;
      let w = 0;
      try {
        w = typeof g.width === 'function' ? g.width(this) : g.width;
      } catch (e) {
        logException(this.state, e, `gutter:${g.id}`);
      }
      w = Math.max(0, Math.min(MAX_GUTTER, w | 0));
      this._gutterX[i] = x;
      this._gutterW[i] = w;
      this._gutterColor[i] = g.color ? parseColor(g.color) : this._theme.gutter;
      x += w;
      if (g.lineDependent !== false) deps = true;
    }
    this._gutterX[count] = x;
    this._gutterDeps = deps;
    const cols = x > 0 ? x + 1 : 0;
    const changed = cols !== this._gutterCols;
    this._gutterCols = cols;
    return changed;
  }

  /** @hot Gutter glyphs of a line into the gutter scratch; returns their count. */
  private _gutterRow(line: number): number {
    const gs = this._gutters;
    const out = this._gutterText;
    const atlas = this.surface.atlas;
    let n = 0;
    for (let i = 0; i < gs.length && i < 8; i++) {
      const w = this._gutterW[i]!;
      if (w === 0) continue;
      const g = gs[i]!;
      let len = 0;
      try {
        len = g.lineText(this, line, out) | 0;
      } catch (e) {
        // mem-allow: error path
        logException(this.state, e, `gutter:${g.id}`);
      }
      if (len > w) len = w;
      const x = this._gutterX[i]! + (g.align === 'left' ? 0 : w - len);
      const color = this._gutterColor[i]!;
      for (let j = 0; j < len; j++) {
        const cp = out[j]!;
        if (cp === 32) continue;
        this._gCol[n] = x + j;
        this._gGlyph[n] = atlas.glyphCp(cp, 1);
        this._gFg[n] = color;
        n++;
      }
    }
    return n;
  }

  /** @hot Decoration sets of this frame, lowest precedence first; rebuilds rows and rects when they change. */
  private _collectDecorations(d: DirtySet): void {
    const fs = this.state.facet(decorations);
    const plugins = this._plugins;
    const next = this._decoPrev;
    let k = 0;
    for (let i = plugins.length - 1; i >= 0; i--) {
      const p = plugins[i]!;
      const get = p.plugin.spec.decorations;
      if (get === undefined || p.value === null) continue;
      try {
        next[k++] = get(p.value);
      } catch (e) {
        logException(this.state, e, 'ViewPlugin.decorations');
      }
    }
    for (let i = fs.length - 1; i >= 0; i--) {
      const f = fs[i]!;
      try {
        next[k++] = typeof f === 'function' ? f(this) : f;
      } catch (e) {
        logException(this.state, e, 'decorations');
      }
    }
    let k2 = 0;
    for (let i = 0; i < k; i++) if (next[i]!.size > 0) next[k2++] = next[i]!;
    const cur = this._decoSets;
    let same = k2 === this._decoCount;
    for (let i = 0; same && i < k2; i++) if (cur[i] !== next[i]) same = false;
    if (same) return;
    this._decoPrev = cur;
    this._decoSets = next;
    for (let i = k2; i < next.length; i++) next[i] = Decoration.none;
    this._decoCount = k2;
    this.surface.rows.invalidateAll();
    d.flags |= DIRTY_SELECTION;
  }

  /**
   * @hot Decoration text colors and font styles over a row's fresh instances, lowest precedence
   * first. Bold and italic from any set combine; a styled cell gets the glyph in that style (§6.1).
   */
  private _decorateRow(from: number, to: number, c0: number, count: number, start: number): void {
    const cells = this._cells;
    const off = cells.off;
    const fgOut = this.surface.streams.fg;
    const cur = this._deco;
    const fgs = styles.fg;
    const flags = styles.flags;
    if (this._cellStyle.length < count) this._growCellStyle(count);
    const cs = this._cellStyle;
    cs.fill(0, 0, count);
    let styled = false;
    for (let k = 0; k < this._decoCount; k++) {
      cur.reset(this._decoSets[k]!, from);
      let i = 0;
      while (cur.next()) {
        if (cur.from > to) break;
        const id = cur.valueId;
        const color = fgs[id]!;
        const st = flags[id]! & (STYLE_BOLD | STYLE_ITALIC);
        if (color === 0 && st === 0) continue;
        const a = cur.from - from;
        const b = cur.to - from;
        while (i < count && off[c0 + i]! < a) i++;
        for (let j = i; j < count && off[c0 + j]! < b; j++) {
          if (color !== 0) fgOut[start + j] = color;
          cs[j] = cs[j]! | st;
        }
        if (st !== 0) styled = true;
      }
    }
    if (!styled) return;
    const atlas = this.surface.atlas;
    const glyphs = this.surface.streams.glyph;
    for (let j = 0; j < count; j++) {
      const st = cs[j]!;
      if (st === 0) continue;
      const ci = c0 + j;
      const info = cells.info[ci]!;
      glyphs[start + j] = (info & INFO_MULTI) !== 0 ? atlas.glyphUnits(cells.units, cells.ustart[ci]!, cells.ulen[ci]!, info, st) : atlas.glyphCp(cells.cp[ci]!, info, st);
    }
  }

  /** @cold */
  private _growCellStyle(count: number): void {
    this._cellStyle = new Uint8Array(Math.max(count, this._cellStyle.length * 2));
  }

  /** @hot Decoration rectangles for the visible lines: backgrounds under the text, or lines over it. */
  private _decoRects(n: number, over: boolean): number {
    const state = this.state;
    const doc = state.doc;
    const tab = state.tabSize;
    const s = this.surface;
    const m = this.metrics;
    const first = this.lineAtRow(s.topLine) | 0;
    const last = Math.min(doc.lineCount - 1, this.lineAtRow(s.topLine + Math.ceil(s.textH / m.lineH) + 1)) | 0;
    const from = doc.lineStart(first);
    const to = doc.lineEnd(last);
    const t = styles;
    const cur = this._deco;
    const thin = Math.max(1, Math.round(m.dpr)) | 0;
    const viewEnd = (s.leftCol + Math.ceil(s.textW / m.cellW) + 2) | 0;
    const lineFlags = STYLE_UNDERLINE | STYLE_SQUIGGLE | STYLE_STRIKE;
    for (let k = 0; k < this._decoCount; k++) {
      cur.reset(this._decoSets[k]!, from);
      while (cur.next()) {
        if (cur.from > to) break;
        const id = cur.valueId;
        const fl = t.flags[id]!;
        if (over ? (fl & lineFlags) === 0 : t.bg[id] === 0) continue;
        const a = cur.from > from ? cur.from : from;
        const b = cur.to < to ? cur.to : to;
        const la = doc.lineNumberAt(a) | 0;
        const lb = doc.lineNumberAt(b) | 0;
        for (let line = la; line <= lb; line++) {
          if (!over && (fl & STYLE_LINE) !== 0) {
            n = this._raw(n, this._cellRect(n, line, s.leftCol - 2, viewEnd, 0, 0, PAL_RAW), t.bg[id]!);
            continue;
          }
          const start = doc.lineStart(line);
          const end = doc.lineEnd(line);
          const c0 = a > start ? cellColumnAt(doc, start, a, tab) : 0;
          const c1 = b < end ? cellColumnAt(doc, start, b, tab) : lineColumns(doc, start, end, tab);
          if (c1 <= c0) continue;
          if (!over) {
            n = this._raw(n, this._cellRect(n, line, c0, c1, 0, 0, PAL_RAW), t.bg[id]!);
            continue;
          }
          const color = t.fg[id]! !== 0 ? t.fg[id]! : this._theme.foreground;
          if ((fl & STYLE_UNDERLINE) !== 0) n = this._raw(n, this._cellRect(n, line, c0, c1, 0, thin, PAL_RAW), color);
          if ((fl & STYLE_STRIKE) !== 0) {
            const k2 = this._raw(n, this._cellRect(n, line, c0, c1, 0, thin, PAL_RAW), color);
            if (k2 > n) s.rects[n * RECT_FLOATS + 1] = s.rects[n * RECT_FLOATS + 1]! - ((m.lineH / 2) | 0);
            n = k2;
          }
          if ((fl & STYLE_SQUIGGLE) !== 0) n = this._squiggle(n, line, c0, c1, color, thin);
        }
      }
    }
    return n;
  }

  /** @hot A wavy underline: two offset half-cell dashes per cell. */
  private _squiggle(n: number, line: number, c0: number, c1: number, color: number, thin: number): number {
    const s = this.surface;
    for (let c = c0; c < c1; c++) {
      const k = this._cellRect(n, line, c, c + 1, 0, thin * 2, PAL_RAW);
      if (k === n) continue;
      const o = n * RECT_FLOATS;
      const r = s.rects;
      const half = Math.max(1, r[o + 2]! / 2) | 0;
      const x = (r[o]! + half) | 0;
      const y = (r[o + 1]! + thin) | 0;
      r[o + 2] = half;
      r[o + 3] = thin;
      s.rectBits[o + 4] = color;
      n = this._raw(k, this._rectAt(k, x, y, half, thin, PAL_RAW), color);
    }
    return n;
  }

  /** @hot Render layer rectangles (§8.2) for the visible lines. */
  private _layerRects(n: number, under: boolean): number {
    const layers = this._layers;
    const top = this.surface.topLine;
    const first = this.lineAtRow(top) | 0;
    const last = Math.min(this.state.doc.lineCount - 1, this.lineAtRow(top + this.visibleLineCount)) | 0;
    this._sinkN = n;
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i]!;
      if ((l.under === true) !== under) continue;
      try {
        l.build(this, this._sink, first, last);
      } catch (e) {
        logException(this.state, e, 'renderLayer');
      }
    }
    return this._sinkN;
  }

  /** @hot Sets the color of the rectangle `_cellRect` or `_rectAt` added at `prev`, if it added one. */
  private _raw(prev: number, next: number, color: number): number {
    if (next > prev) this.surface.rectBits[prev * RECT_FLOATS + 4] = color;
    return next;
  }

  /** @hot Stage 3: moves the row window and lays out dirty rows into the frame's cell scratch. */
  private _layout(d: DirtySet): number {
    const s = this.surface;
    const rows = s.rows;
    const m = this.metrics;
    if ((d.flags & DIRTY_ALL) !== 0 || s.atlasGeneration !== s.atlas.generation) {
      rows.invalidateAll();
      s.atlasGeneration = s.atlas.generation;
    }
    const lineCount = this._rowCount();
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
    for (let row = first; row < end; row++) {
      const slot = rows.slotOf(row);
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
      this._layoutRow(this.lineAtRow(row), slot, flags, viewCols);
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
    this._rowDoc[slot] = line;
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
    const hasGutters = this._gutterCols > 0;
    for (let k = 0; k < n; k++) {
      const slot = this._dirtySlots[k]!;
      const c0 = this._dirtyStart[k]!;
      const textCount = this._dirtyStart[k + 1]! - c0;
      const gn = hasGutters ? this._gutterRow(this._rowDoc[slot]!) : 0;
      const count = textCount + gn;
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
      for (let i = 0; i < textCount; i++) {
        const ci = c0 + i;
        const info = cells.info[ci]!;
        const at = start + i;
        st.cell[at] = (slotBits | (cells.col[ci]! - base)) >>> 0;
        st.glyph[at] = (info & INFO_MULTI) !== 0 ? atlas.glyphUnits(cells.units, cells.ustart[ci]!, cells.ulen[ci]!, info) : atlas.glyphCp(cells.cp[ci]!, info);
        st.fg[at] = (info & INFO_INVISIBLE) !== 0 ? inv : fg;
      }
      if (this._decoCount > 0 && textCount > 0) this._decorateRow(rows.from[slot]!, this._rowTo[slot]!, c0, textCount, start);
      for (let i = 0; i < gn; i++) {
        const at = start + textCount + i;
        st.cell[at] = (slotBits | GUTTER_BIT | this._gCol[i]!) >>> 0;
        st.glyph[at] = this._gGlyph[i]!;
        st.fg[at] = this._gFg[i]!;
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
    if ((d.flags & (DIRTY_SCROLLBARS | DIRTY_SELECTION | DIRTY_VIEWPORT | DIRTY_SIZE)) !== 0) this._buildRects();
  }

  /** @hot The rectangle layers: selection under the text, carets and composition over it, then scrollbars. */
  private _buildRects(): void {
    const s = this.surface;
    const sel = this.state.selection;
    if (this._selFor !== sel || this._selDoc !== this.state.doc) this._cacheSelection();
    const focused = this._focused;
    let n = 0;
    if (this._layers.length > 0) n = this._layerRects(n, true);
    if (this._decoCount > 0) n = this._decoRects(n, false);
    n = this._selectionRects(n, focused ? PAL_SELECTION : PAL_SELECTION_INACTIVE);
    s.underRects = n;
    if (this._decoCount > 0) n = this._decoRects(n, true);
    if (this._layers.length > 0) n = this._layerRects(n, false);
    if (focused && this._caretOn) n = this._caretRects(n);
    if (this._mouse.dropPos >= 0) n = this._dropCaret(n);
    if (this._mouse.handlesFor !== null) n = this._handleRects(n);
    if (this._input.composing) n = this._compositionRects(n);
    s.textRects = n - s.underRects;
    n = this._buildScrollbars(n);
    s.rectCount = n;
    s.rectsDirty = true;
  }

  /** @hot Line and column of every selection endpoint, recomputed when the selection or document changes. */
  private _cacheSelection(): void {
    const state = this.state;
    const sel = state.selection;
    const doc = state.doc;
    const tab = state.tabSize;
    this._selFor = sel;
    this._selDoc = doc;
    const count = sel.count;
    if (this._selGeo.length < count * 6) this._growSelGeo(count * 6);
    const g = this._selGeo;
    for (let i = 0; i < count; i++) {
      const from = sel.from(i);
      const to = sel.to(i);
      const head = sel.head(i);
      const o = i * 6;
      const fl = doc.lineNumberAt(from) | 0;
      g[o] = fl;
      g[o + 1] = cellColumnAt(doc, doc.lineStart(fl), from, tab);
      const tl = to === from ? fl : doc.lineNumberAt(to) | 0;
      g[o + 2] = tl;
      g[o + 3] = to === from ? g[o + 1]! : cellColumnAt(doc, doc.lineStart(tl), to, tab);
      const onFrom = head === from;
      g[o + 4] = onFrom ? fl : tl;
      g[o + 5] = onFrom ? g[o + 1]! : g[o + 3]!;
    }
    this._selCount = count;
  }

  /** @cold */
  private _growSelGeo(n: number): void {
    let len = this._selGeo.length;
    while (len < n) len *= 2;
    this._selGeo = new Int32Array(len);
  }

  /** @hot Selection backgrounds for the visible lines. */
  private _selectionRects(n: number, color: number): number {
    const s = this.surface;
    const m = this.metrics;
    const rows = s.rows;
    const g = this._selGeo;
    const first = this.lineAtRow(s.topLine) | 0;
    const last = this.lineAtRow(s.topLine + Math.ceil(s.textH / m.lineH) + 1) | 0;
    const viewEndCol = (s.leftCol + Math.ceil(s.textW / m.cellW) + 1) | 0;
    for (let i = 0; i < this._selCount; i++) {
      const o = i * 6;
      const fl = g[o]!;
      const tl = g[o + 2]!;
      if (fl === tl && g[o + 1] === g[o + 3]) continue;
      if (tl < first) continue;
      if (fl > last) break;
      const a = fl < first ? first : fl;
      const b = tl > last ? last : tl;
      for (let line = a; line <= b; line++) {
        const c0 = line === fl ? g[o + 1]! : 0;
        let c1: number;
        if (line === tl) c1 = g[o + 3]!;
        else {
          // The line break is selected too: one cell past the line end.
          const slot = rows.slotOf(this.rowOfLine(line));
          const cols = slot >= 0 ? rows.cols[slot]! : -1;
          c1 = cols >= 0 ? cols + 1 : viewEndCol;
        }
        if (c1 > c0) n = this._cellRect(n, line, c0, c1, 0, 0, color);
      }
    }
    return n;
  }

  /** @hot One caret per selection range on a visible line. */
  private _caretRects(n: number): number {
    const s = this.surface;
    const m = this.metrics;
    const g = this._selGeo;
    const first = this.lineAtRow(s.topLine) | 0;
    const last = this.lineAtRow(s.topLine + Math.ceil(s.textH / m.lineH) + 1) | 0;
    const w = Math.max(1, Math.round(2 * m.dpr)) | 0;
    for (let i = 0; i < this._selCount; i++) {
      const line = g[i * 6 + 4]!;
      if (line < first) continue;
      if (line > last) break;
      n = this._cellRect(n, line, g[i * 6 + 5]!, -1, w, 0, PAL_CARET);
    }
    return n;
  }

  /** @cold The drop caret while dragging a selection. */
  private _dropCaret(n: number): number {
    const doc = this.state.doc;
    const pos = Math.min(this._mouse.dropPos, doc.length);
    const line = doc.lineNumberAt(pos);
    const w = Math.max(1, Math.round(2 * this.metrics.dpr)) | 0;
    return this._cellRect(n, line, cellColumnAt(doc, doc.lineStart(line), pos, this.state.tabSize), -1, w, 0, PAL_CARET);
  }

  /** @cold Touch selection handles: a knob below each end of the main range (plan §9.3). */
  private _handleRects(n: number): number {
    const mouse = this._mouse;
    const sel = this.state.selection;
    if (mouse.handlesFor !== sel) {
      mouse.handlesFor = null;
      return n;
    }
    const dpr = this.metrics.dpr;
    const size = Math.round(mouse.handleSize * dpr) | 0;
    for (let end = 0; end < 2; end++) {
      const c = mouse.handleGeometry(sel, end);
      n = this._rectAt(n, Math.round(c.x * dpr - size / 2) | 0, Math.round(c.y * dpr - size / 2) | 0, size, size, PAL_CARET);
    }
    return n;
  }

  /** @cold Underline under the IME composition text (once per composition update). */
  private _compositionRects(n: number): number {
    const doc = this.state.doc;
    const tab = this.state.tabSize;
    const from = Math.min(this._input.compFrom, doc.length);
    const to = Math.min(this._input.compTo, doc.length);
    if (to <= from) return n;
    const fl = doc.lineNumberAt(from);
    const tl = doc.lineNumberAt(to);
    const h = Math.max(1, Math.round(this.metrics.dpr)) | 0;
    for (let line = fl; line <= tl; line++) {
      const start = doc.lineStart(line);
      const c0 = line === fl ? cellColumnAt(doc, start, from, tab) : 0;
      const c1 = line === tl ? cellColumnAt(doc, start, to, tab) : lineColumns(doc, start, doc.lineEnd(line), tab);
      if (c1 > c0) n = this._cellRect(n, line, c0, c1, 0, h, PAL_COMPOSITION);
    }
    return n;
  }

  /**
   * @hot A rectangle over cells `[c0, c1)` of `line` in device px. `c1 < 0` gives a caret of width
   * `w` at `c0`; `h > 0` gives an underline of that height at the bottom of the line.
   */
  private _cellRect(n: number, line: number, c0: number, c1: number, w: number, h: number, color: number): number {
    const s = this.surface;
    const m = this.metrics;
    if (this._isHidden(line)) return n;
    const y = (s.textY + (this.rowOfLine(line) - s.topLine) * m.lineH - s.fracY) | 0;
    const x0 = Math.round(s.textX + (c0 - s.leftCol) * m.cellW - s.fracX) | 0;
    const lo = (s.textX - m.cellW) | 0;
    const hi = (s.textX + s.textW + m.cellW) | 0;
    let x = x0;
    let rw = w;
    if (c1 >= 0) {
      const x1 = Math.round(s.textX + (c1 - s.leftCol) * m.cellW - s.fracX) | 0;
      x = x0 < lo ? lo : x0;
      rw = (x1 > hi ? hi : x1) - x;
      if (rw <= 0) return n;
    } else if (x0 < lo || x0 > hi) return n;
    const top = h > 0 ? y + m.lineH - h : y;
    return this._rectAt(n, x, top | 0, rw, h > 0 ? h : m.lineH | 0, color);
  }

  /** @hot Scrollbar thumbs as rectangles from index `n` (drawn in GL; the DOM layer only hit-tests). */
  private _buildScrollbars(n: number): number {
    const s = this.surface;
    const dpr = this.metrics.dpr;
    const sb = Math.round(this._sbCss * dpr) | 0;
    const inset = Math.max(1, Math.round(2 * dpr)) | 0;
    // Thumbs snap to device pixels; int32 values also pass to `_rect` without boxing (MEM-2).
    const vTrack = this._thumbFor(DRAG_V);
    if (thumb.size > 0 && vTrack > 0) {
      n = this._rect(n, s.width - sb + inset, Math.round(thumb.pos) | 0, sb - 2 * inset, Math.round(thumb.size) | 0, this._drag === DRAG_V);
    }
    const hTrack = this._thumbFor(DRAG_H);
    if (thumb.size > 0 && hTrack > 0) {
      n = this._rect(n, Math.round(thumb.pos) | 0, s.height - sb + inset, Math.round(thumb.size) | 0, sb - 2 * inset, this._drag === DRAG_H);
    }
    return n;
  }

  /** @hot */
  private _rect(i: number, x: number, y: number, w: number, h: number, active: boolean): number {
    return this._rectAt(i, x, y, w, h, active ? PAL_THUMB_ACTIVE : PAL_THUMB);
  }

  /** @hot `color` is a `PAL_*` index. */
  private _rectAt(i: number, x: number, y: number, w: number, h: number, color: number): number {
    const s = this.surface;
    if ((i + 1) * RECT_FLOATS > s.rects.length) s.reserveRects(i + 1);
    const o = i * RECT_FLOATS;
    s.rects[o] = x;
    s.rects[o + 1] = y;
    s.rects[o + 2] = w;
    s.rects[o + 3] = h;
    s.rectBits[o + 4] = this._palette[color]!;
    return i + 1;
  }

  // --- Idle clock ---------------------------------------------------------------------------------

  /** @hot Idle task: computes line widths (for the horizontal scroll range) in time slices. */
  _idle(deadline: number): boolean {
    if (this._destroyed) return false;
    const doc: TextBuffer = this.state.doc;
    const tab = this.state.tabSize;
    const n = Math.min(doc.lineCount, this._lineTable.lineCount, this._widthEnd);
    const before = this._maxCols;
    while (this._widthLine < n) {
      if ((this._widthLine & 63) === 0 && performance.now() > deadline) break;
      const line = this._widthLine;
      const known = this._widths.get(line);
      if (known !== WIDTH_UNKNOWN) {
        // Known widths still count: after the longest line shrinks, the rescan finds the next one.
        if (known > this._maxCols) this._noteWidth(line, known);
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
    if (this._widthLine < n) return true;
    this._widthLine = WIDTH_ALL;
    this._widthEnd = 0;
    return false;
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
    const b = new Int32Array(n);
    b.set(this._rowDoc);
    this._rowDoc = b;
  }
}

