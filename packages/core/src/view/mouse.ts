import { boxSelection } from '../commands/box.js';
import { CLASS_NEWLINE, CLASS_WORD, charClass, wordAt } from '../commands/text.js';
import { SelectionBuilder, SelectionSet } from '../state/selection.js';
import { EditorState } from '../state/transaction.js';
import type { TextBuffer } from '../text/piece-tree.js';
import { detectPlatform } from './context-keys.js';
import type { EditorView } from './editor-view.js';
import { logException, type MouseSelectionStyle, type ViewUpdate } from './plugin.js';

// Mouse, touch and pen gestures (plan §9.2, §9.3). Presses, clicks and releases dispatch at once;
// pointer movement during a drag is only recorded and sampled once per frame (stage 0, §3.1) into
// at most one selection transaction, together with autoscroll and touch inertia. Cold: this code
// runs per pointer event or per frame of an active gesture, never in an idle frame.

export interface MouseOptions {
  /** Modifier that adds cursors on click: Alt (Option on macOS, the default) or Ctrl/Cmd. */
  multiCursorModifier?: 'alt' | 'mod';
  /** Dragging a selection moves it (copies with Alt on macOS, Ctrl elsewhere). Default true. */
  dragAndDrop?: boolean;
}

/** The `contextmenu` event: where it happened and whether it landed in the selection. */
export interface ContextMenuInfo {
  readonly pos: number;
  /** CSS px relative to `view.dom`. */
  readonly x: number;
  readonly y: number;
  readonly inSelection: boolean;
  /** The native event; call `preventDefault()` to replace the browser menu. */
  readonly event: MouseEvent;
}

const NONE = 0;
const SELECT = 1;
const BOX = 2;
const DRAG_PENDING = 3;
const DRAG = 4;
const TOUCH_PENDING = 5;
const TOUCH_PAN = 6;
const HANDLE = 7;
/** A `mouseSelectionStyle` gesture (§8.7). */
const CUSTOM = 8;

const UNIT_CHAR = 1;
const UNIT_WORD = 2;
const UNIT_LINE = 3;

const CLICK_MS = 500;
const CLICK_SLOP = 4;
const DRAG_SLOP = 4;
const TOUCH_SLOP = 8;
const LONG_PRESS_MS = 500;
const MIDDLE_PASTE_MS = 300;
/** Autoscroll speed per CSS px outside the text area, in CSS px per ms. */
const AUTOSCROLL = 0.02;
const AUTOSCROLL_MIN = 0.1;
const INERTIA_MS = 325;
const INERTIA_STOP = 0.02;
const INERTIA_IDLE_MS = 100;
const HANDLE_CSS = 12;
const HANDLE_HIT = 24;

const word = new Int32Array(2);
const builder = new SelectionBuilder();

/** The run of characters of one class around `pos` on its line (double-click): a word first. */
export function classRunAt(doc: TextBuffer, pos: number, wordChars: string, out: Int32Array): void {
  if (wordAt(doc, pos, wordChars, out)) return;
  const line = doc.lineNumberAt(pos);
  const start = doc.lineStart(line);
  const end = doc.lineEnd(line);
  let at = pos < end ? pos : pos - 1;
  if (at < start) {
    out[0] = out[1] = pos;
    return;
  }
  const cls = charClass(doc.charCodeAt(at), wordChars);
  if (cls === CLASS_NEWLINE || cls === CLASS_WORD) at = pos;
  let from = at;
  let to = at + 1;
  while (from > start && charClass(doc.charCodeAt(from - 1), wordChars) === cls) from--;
  while (to < end && charClass(doc.charCodeAt(to), wordChars) === cls) to++;
  out[0] = from;
  out[1] = to;
}

/**
 * Anchor and head (into `out`) of a drag that started on [oFrom, oTo] and is now at `pos`,
 * extending by `unit`: characters, whole words or whole lines (with their line break).
 */
export function extendByUnit(state: EditorState, unit: number, oFrom: number, oTo: number, pos: number, out: Int32Array): void {
  unitAt(state, unit, pos, word);
  const from = word[0]!;
  const to = word[1]!;
  if (from < oFrom) {
    out[0] = oTo;
    out[1] = from;
  } else {
    out[0] = oFrom;
    out[1] = to > oTo ? to : oTo;
  }
}

/** The unit around `pos` (into `out`): the position itself, its word run, or its line with the line break. */
export function unitAt(state: EditorState, unit: number, pos: number, out: Int32Array): void {
  const doc = state.doc;
  if (unit === UNIT_WORD) return classRunAt(doc, pos, state.facet(EditorState.wordChars), out);
  if (unit === UNIT_LINE) {
    const line = doc.lineNumberAt(pos);
    out[0] = doc.lineStart(line);
    out[1] = line + 1 < doc.lineCount ? doc.lineStart(line + 1) : doc.length;
    return;
  }
  out[0] = out[1] = pos;
}

/** @internal One per view. */
export class MouseController {
  /** Document position of the drop caret while dragging a selection, or -1. */
  dropPos = -1;
  /** Touch selection handles are shown for this selection (null: hidden). */
  handlesFor: SelectionSet | null = null;

  private readonly _view: EditorView;
  private readonly _addMod: 'alt' | 'mod';
  private readonly _dnd: boolean;
  private readonly _mac: boolean;
  private _mode = NONE;
  private _unit = UNIT_CHAR;
  private _pointer = -1;
  private _x = 0;
  private _y = 0;
  private _downX = 0;
  private _downY = 0;
  private _moved = false;
  private _lastTime = -1e9;
  private _lastX = 0;
  private _lastY = 0;
  private _count = 0;
  private _oFrom = 0;
  private _oTo = 0;
  private _base: SelectionSet | null = null;
  private _boxLine = 0;
  private _boxCol = 0;
  private _copy = false;
  private _middleDragEnd = -1e9;
  private _handleEnd = 0;
  private _longPress: ReturnType<typeof setTimeout> | 0 = 0;
  private _vx = 0;
  private _vy = 0;
  private _moveTime = 0;
  private _inertia = false;
  private _lastFrame = -1;
  private readonly _range = new Int32Array(2);
  private _style: MouseSelectionStyle | null = null;
  private _event: PointerEvent | null = null;
  private _extend = false;
  private _multiple = false;

  constructor(view: EditorView, options: MouseOptions = {}) {
    this._view = view;
    this._addMod = options.multiCursorModifier ?? 'alt';
    this._dnd = options.dragAndDrop ?? true;
    this._mac = detectPlatform() === 'mac';
  }

  /** A gesture needs frames: a drag in progress, autoscroll or inertia. */
  get active(): boolean {
    return this._inertia || (this._mode !== NONE && this._mode !== TOUCH_PENDING);
  }

  attach(listen: (target: EventTarget, type: string, fn: (e: Event) => void, capture?: boolean) => void): void {
    const c = this._view.canvas;
    listen(c, 'mousedown', (e) => e.preventDefault());
    // A middle-button box drag is not a primary-selection paste (Linux), which arrives right after
    // the release; a plain middle-click still pastes, at the clicked position.
    listen(
      this._view.dom,
      'paste',
      (e) => {
        if (e.timeStamp - this._middleDragEnd < MIDDLE_PASTE_MS) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      },
      true,
    );
    listen(c, 'pointerdown', (e) => this._down(e as PointerEvent));
    listen(c, 'pointermove', (e) => this._move(e as PointerEvent));
    listen(c, 'pointerup', (e) => this._up(e as PointerEvent));
    listen(c, 'pointercancel', (e) => this._cancel(e as PointerEvent));
    listen(c, 'contextmenu', (e) => this._contextMenu(e as MouseEvent));
  }

  // --- Events -----------------------------------------------------------------------------------

  private _local(e: MouseEvent): void {
    const r = this._view.dom.getBoundingClientRect();
    this._x = e.clientX - r.left;
    this._y = e.clientY - r.top;
  }

  private _down(e: PointerEvent): void {
    const view = this._view;
    this._inertia = false;
    if (this._mode !== NONE) return;
    this._local(e);
    if (e.pointerType === 'touch') return this._touchDown(e);
    if (e.button === 2) return this._rightDown();
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    view.focus();
    this._capture(e);
    const state = view.state;
    const sel = state.selection;
    const pos = this._pos();
    const count = this._clickCount(e);
    this._unit = count >= 3 ? UNIT_LINE : count === 2 ? UNIT_WORD : UNIT_CHAR;
    this._base = null;
    this.handlesFor = null;

    if (e.button === 1 || (e.shiftKey && e.altKey)) {
      this._mode = BOX;
      this._boxLine = this._line();
      this._boxCol = this._col();
      return this._apply();
    }
    if (this._inGutter()) {
      if (e.button === 0 && view._gutterDown(this._x, this._line(), e)) return this._release(e);
      this._unit = UNIT_LINE;
      if (e.shiftKey) this._origin(sel.anchor(sel.main), sel.anchor(sel.main));
      else this._unitOrigin(pos);
      this._mode = SELECT;
      return this._apply();
    }
    const add = this._addMod === 'alt' ? e.altKey : this._mac ? e.metaKey : e.ctrlKey;
    const style = e.button === 0 ? view._selectionStyle(e) : null;
    if (style !== null) {
      this._style = style;
      this._event = e;
      this._extend = e.shiftKey;
      this._multiple = add;
      this._mode = CUSTOM;
      return this._custom();
    }
    if (add) {
      if (count === 1 && sel.count > 1) {
        for (let i = 0; i < sel.count; i++) {
          if (sel.isEmpty(i) && sel.head(i) === pos) return this._remove(i);
        }
      }
      this._base = sel;
    } else if (e.shiftKey) {
      this._unit = UNIT_CHAR;
      this._origin(sel.anchor(sel.main), sel.anchor(sel.main));
      this._mode = SELECT;
      return this._apply();
    } else if (count === 1 && this._dnd && !state.readOnly && insideSelection(sel, pos)) {
      this._mode = DRAG_PENDING;
      return;
    }
    this._unitOrigin(pos);
    this._mode = SELECT;
    this._apply();
  }

  private _move(e: PointerEvent): void {
    if (e.pointerId !== this._pointer || this._mode === NONE) return;
    this._local(e);
    const mode = this._mode;
    if (mode === TOUCH_PENDING || mode === TOUCH_PAN) return this._touchMove(e);
    if (mode === DRAG_PENDING) {
      if (Math.hypot(this._x - this._downX, this._y - this._downY) < DRAG_SLOP) return;
      this._mode = DRAG;
    }
    if (mode === CUSTOM) this._event = e;
    this._copy = this._mac ? e.altKey : e.ctrlKey;
    this._moved = true;
    this._view.requestFrame();
  }

  private _up(e: PointerEvent): void {
    if (e.pointerId !== this._pointer) return;
    this._local(e);
    const mode = this._mode;
    this._release(e);
    if (mode === TOUCH_PENDING || mode === TOUCH_PAN) return this._touchUp(mode === TOUCH_PAN, e.timeStamp);
    if (mode === HANDLE) return this._dragHandle();
    if (mode === DRAG_PENDING) {
      const p = this._pos();
      this._view.dispatch({ selection: { anchor: p }, userEvent: 'select.pointer' });
      return;
    }
    if (mode === DRAG) {
      this._copy = this._mac ? e.altKey : e.ctrlKey;
      this._drop(this._pos());
      return;
    }
    if (mode === BOX && e.button === 1) {
      if (this._x !== this._downX || this._y !== this._downY) this._middleDragEnd = e.timeStamp;
      else this._view.dispatch({ selection: { anchor: this._pos() }, userEvent: 'select.pointer' });
    }
    if (mode === CUSTOM) {
      this._event = e;
      if (this._moved) this._custom();
      this._style = null;
      this._event = null;
      return;
    }
    if (this._moved && (mode === SELECT || mode === BOX)) this._apply(mode);
  }

  /** @cold Dispatches the custom style's selection for the latest pointer event. */
  private _custom(): void {
    const view = this._view;
    const style = this._style;
    if (style === null || this._event === null) return;
    let next: SelectionSet;
    try {
      next = style.get(this._event, this._extend, this._multiple);
    } catch (e) {
      logException(view.state, e, 'mouseSelectionStyle');
      this._mode = NONE;
      this._style = null;
      return;
    }
    if (!next.eq(view.state.selection)) view.dispatch({ selection: next, userEvent: 'select.pointer' });
  }

  /** @cold Frame stage 2: a custom gesture's style sees view updates and may ask for a recompute. */
  customUpdate(u: ViewUpdate): void {
    const style = this._style;
    if (this._mode !== CUSTOM || style === null || style.update === undefined) return;
    try {
      if (style.update(u) === true) this._moved = true;
    } catch (e) {
      logException(u.state, e, 'mouseSelectionStyle');
    }
  }

  private _cancel(e: PointerEvent): void {
    if (e.pointerId !== this._pointer) return;
    this._release(e);
  }

  private _capture(e: PointerEvent): void {
    this._pointer = e.pointerId;
    this._downX = this._x;
    this._downY = this._y;
    this._moved = false;
    this._view.canvas.setPointerCapture?.(e.pointerId);
  }

  private _release(e: PointerEvent): void {
    const c = this._view.canvas;
    if (c.hasPointerCapture?.(e.pointerId)) c.releasePointerCapture(e.pointerId);
    this._mode = NONE;
    this._style = null;
    this._pointer = -1;
    if (this._longPress !== 0) clearTimeout(this._longPress);
    this._longPress = 0;
    if (this.dropPos >= 0) {
      this.dropPos = -1;
      this._view._markSelection();
    }
  }

  private _clickCount(e: PointerEvent): number {
    const near = Math.abs(this._x - this._lastX) <= CLICK_SLOP && Math.abs(this._y - this._lastY) <= CLICK_SLOP;
    this._count = near && e.timeStamp - this._lastTime < CLICK_MS ? this._count + 1 : 1;
    if (e.detail > 0) this._count = e.detail;
    this._lastTime = e.timeStamp;
    this._lastX = this._x;
    this._lastY = this._y;
    return this._count > 3 ? 3 : this._count;
  }

  private _rightDown(): void {
    const view = this._view;
    view.focus();
    const pos = this._pos();
    if (!insideSelection(view.state.selection, pos)) view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' });
  }

  private _contextMenu(e: MouseEvent): void {
    this._local(e);
    const view = this._view;
    const pos = this._pos();
    view._emitContextMenu({ pos, x: this._x, y: this._y, inSelection: insideSelection(view.state.selection, pos), event: e });
  }

  private _remove(i: number): void {
    const sel = this._view.state.selection;
    for (let k = 0; k < sel.count; k++) if (k !== i) builder.add(sel.anchor(k), sel.head(k), sel.goalCol(k));
    const main = sel.main === i ? builder.count - 1 : sel.main > i ? sel.main - 1 : sel.main;
    this._view.dispatch({ selection: builder.finish(main), userEvent: 'select.pointer' });
  }

  // --- Frame sampling ---------------------------------------------------------------------------

  /** Stage 0 of a frame during a gesture: autoscroll, inertia and the recorded pointer position. */
  sample(time: number): void {
    const dt = this._lastFrame < 0 ? 16 : Math.min(64, time - this._lastFrame);
    this._lastFrame = time;
    if (this._inertia) return this._stepInertia(dt);
    const mode = this._mode;
    if (mode !== SELECT && mode !== BOX && mode !== DRAG && mode !== HANDLE && mode !== CUSTOM) {
      this._lastFrame = -1;
      return;
    }
    const scrolled = mode !== HANDLE && this._autoscroll(dt);
    if (!this._moved && !scrolled) return;
    this._moved = false;
    if (mode === DRAG) {
      const p = this._pos();
      if (p !== this.dropPos) {
        this.dropPos = p;
        this._view._markSelection();
      }
    } else if (mode === HANDLE) this._dragHandle();
    else if (mode === CUSTOM) this._custom();
    else this._apply();
  }

  /** Scrolls towards a pointer outside the text area; true when it scrolled. */
  private _autoscroll(dt: number): boolean {
    const view = this._view;
    const s = view.surface;
    const dpr = view.metrics.dpr;
    const w = (s.textX + s.textW) / dpr;
    const h = s.textH / dpr;
    const dy = this._y < 0 ? this._y : this._y > h ? this._y - h : 0;
    const dx = this._x < 0 ? this._x : this._x > w ? this._x - w : 0;
    if (dx === 0 && dy === 0) return false;
    const top = clamp(view.scrollTop + autoscrollStep(dy, dt), view.maxScrollTop);
    const left = clamp(view.scrollLeft + autoscrollStep(dx, dt), view.maxScrollLeft);
    view.requestFrame();
    if (top === view.scrollTop && left === view.scrollLeft) return false;
    view.scrollTo({ top, left });
    return true;
  }

  /** Builds and dispatches the selection of the SELECT or BOX gesture at the pointer. */
  private _apply(mode: number = this._mode): void {
    const view = this._view;
    const state = view.state;
    let next: SelectionSet;
    if (mode === BOX) {
      next = boxSelection(state, this._boxLine, this._boxCol, this._line(), this._col());
    } else {
      extendByUnit(state, this._unit, this._oFrom, this._oTo, this._pos(), this._range);
      const base = this._base;
      if (base) {
        for (let i = 0; i < base.count; i++) builder.add(base.anchor(i), base.head(i), base.goalCol(i));
        builder.add(this._range[0]!, this._range[1]!);
        next = builder.finish();
      } else next = SelectionSet.range(this._range[0]!, this._range[1]!);
    }
    if (next.eq(state.selection)) return;
    view.dispatch({ selection: next, userEvent: 'select.pointer' });
  }

  private _origin(from: number, to: number): void {
    this._oFrom = from;
    this._oTo = to;
  }

  /** The origin of a drag starting at `pos`: the position, or the word or line around it. */
  private _unitOrigin(pos: number): void {
    const state = this._view.state;
    unitAt(state, this._unit, pos, this._range);
    this._origin(this._range[0]!, this._range[1]!);
  }

  /** Moves or copies the selected text to `pos` (one transaction, one undo step). */
  private _drop(pos: number): void {
    const view = this._view;
    const state = view.state;
    const sel = state.selection;
    if (insideSelection(sel, pos) || touchesSelection(sel, pos)) return;
    const doc = state.doc;
    let text = '';
    const changes: { from: number; to: number; insert?: string }[] = [];
    let before = 0;
    for (let i = 0; i < sel.count; i++) {
      if (sel.isEmpty(i)) continue;
      const from = sel.from(i);
      const to = sel.to(i);
      text += (text.length > 0 ? '\n' : '') + doc.sliceString(from, to);
      if (!this._copy) {
        changes.push({ from, to });
        if (to <= pos) before += to - from;
      }
    }
    if (text.length === 0) return;
    changes.push({ from: pos, to: pos, insert: text });
    changes.sort((a, b) => a.from - b.from);
    const at = pos - before;
    view.dispatch({ changes, selection: { anchor: at, head: at + text.length }, userEvent: this._copy ? 'input.drop' : 'move.drop', scrollIntoView: true });
  }

  // --- Touch -----------------------------------------------------------------------------------

  private _touchDown(e: PointerEvent): void {
    this._capture(e);
    const sel = this.handlesFor;
    if (sel && sel === this._view.state.selection) {
      const end = this._handleAt(sel);
      if (end >= 0) {
        this._mode = HANDLE;
        this._handleEnd = end;
        return;
      }
    }
    this._mode = TOUCH_PENDING;
    this._vx = this._vy = 0;
    this._moveTime = e.timeStamp;
    this._longPress = setTimeout(() => this._onLongPress(), LONG_PRESS_MS);
  }

  private _touchMove(e: PointerEvent): void {
    if (this._mode === TOUCH_PENDING) {
      if (Math.hypot(this._x - this._downX, this._y - this._downY) < TOUCH_SLOP) return;
      this._mode = TOUCH_PAN;
      if (this._longPress !== 0) clearTimeout(this._longPress);
      this._longPress = 0;
    }
    const view = this._view;
    const dx = this._x - this._downX;
    const dy = this._y - this._downY;
    this._downX = this._x;
    this._downY = this._y;
    const dt = Math.max(1, e.timeStamp - this._moveTime);
    this._moveTime = e.timeStamp;
    this._vx = 0.8 * (-dx / dt) + 0.2 * this._vx;
    this._vy = 0.8 * (-dy / dt) + 0.2 * this._vy;
    view.scrollTo({ top: clamp(view.scrollTop - dy, view.maxScrollTop), left: clamp(view.scrollLeft - dx, view.maxScrollLeft) });
  }

  private _touchUp(panned: boolean, time: number): void {
    const view = this._view;
    if (panned) {
      // A finger that stopped before lifting leaves no momentum.
      if (time - this._moveTime > INERTIA_IDLE_MS) this._vx = this._vy = 0;
      if (Math.abs(this._vx) > INERTIA_STOP || Math.abs(this._vy) > INERTIA_STOP) {
        this._inertia = true;
        this._lastFrame = -1;
        view.requestFrame();
      }
      return;
    }
    if (this.handlesFor === view.state.selection && insideSelection(view.state.selection, this._pos())) return;
    this.handlesFor = null;
    view.focus();
    view.dispatch({ selection: { anchor: this._pos() }, userEvent: 'select.pointer' });
  }

  private _onLongPress(): void {
    this._longPress = 0;
    if (this._mode !== TOUCH_PENDING) return;
    const view = this._view;
    const state = view.state;
    classRunAt(state.doc, this._pos(), state.facet(EditorState.wordChars), word);
    view.focus();
    view.dispatch({ selection: { anchor: word[0]!, head: word[1]! }, userEvent: 'select.pointer' });
    this.handlesFor = view.state.selection;
    view._markSelection();
    this._mode = HANDLE;
    this._handleEnd = -1;
  }

  private _stepInertia(dt: number): void {
    const view = this._view;
    const k = Math.exp(-dt / INERTIA_MS);
    this._vx *= k;
    this._vy *= k;
    const top = clamp(view.scrollTop + this._vy * dt, view.maxScrollTop);
    const left = clamp(view.scrollLeft + this._vx * dt, view.maxScrollLeft);
    if ((Math.abs(this._vx) < INERTIA_STOP && Math.abs(this._vy) < INERTIA_STOP) || (top === view.scrollTop && left === view.scrollLeft)) {
      this._inertia = false;
      this._lastFrame = -1;
      return;
    }
    view.scrollTo({ top, left });
  }

  /** Which handle of the main range the touch is on: 0 start, 1 end, -1 neither. */
  private _handleAt(sel: SelectionSet): number {
    let best = -1;
    let bestD = HANDLE_HIT;
    for (let end = 0; end < 2; end++) {
      const c = this.handleGeometry(sel, end);
      const d = Math.hypot(this._x - c.x, this._y - c.y);
      if (d < bestD) {
        bestD = d;
        best = end;
      }
    }
    return best;
  }

  /** Center of a handle knob in CSS px relative to `dom` (0: start, 1: end of the main range). */
  handleGeometry(sel: SelectionSet, end: number): { x: number; y: number } {
    const view = this._view;
    const pos = end === 0 ? sel.from(sel.main) : sel.to(sel.main);
    const c = view.coordsAtPos(pos);
    return { x: c.left + (end === 0 ? -HANDLE_CSS / 2 : HANDLE_CSS / 2), y: c.bottom + HANDLE_CSS / 2 };
  }

  /** Knob size in CSS px. */
  get handleSize(): number {
    return HANDLE_CSS;
  }

  private _dragHandle(): void {
    const view = this._view;
    const sel = view.state.selection;
    if (this._handleEnd < 0) return;
    const lineH = view.lineHeight;
    const pos = view.posAtCoords({ x: this._x, y: this._y - HANDLE_CSS / 2 - lineH / 2 });
    const other = this._handleEnd === 0 ? sel.to(sel.main) : sel.from(sel.main);
    if (pos === other) return;
    view.dispatch({ selection: { anchor: other, head: pos }, userEvent: 'select.pointer' });
    this.handlesFor = view.state.selection;
  }

  // --- Hit testing --------------------------------------------------------------------------------

  private _pos(): number {
    return this._view.posAtCoords({ x: this._x, y: this._y });
  }

  /** Line under the pointer (clamped to the document). */
  private _line(): number {
    const view = this._view;
    const row = Math.floor((this._y + view.scrollTop) / view.lineHeight);
    return row < 0 ? 0 : Math.min(view.state.doc.lineCount - 1, view.lineAtRow(row));
  }

  /** Cell column under the pointer, rounded to the nearest cell edge; may lie past the line end. */
  private _col(): number {
    const view = this._view;
    const m = view.metrics;
    const col = Math.round((this._x * m.dpr - view.surface.textX + view.scrollLeft * m.dpr) / m.cellW);
    return col < 0 ? 0 : col;
  }

  private _inGutter(): boolean {
    return this._x * this._view.metrics.dpr < this._view.surface.textX;
  }
}

/** CSS px to scroll this frame for a pointer `d` CSS px outside the text area: speed grows with the distance. */
function autoscrollStep(d: number, dt: number): number {
  return d === 0 ? 0 : Math.sign(d) * (AUTOSCROLL_MIN + AUTOSCROLL * Math.abs(d)) * dt;
}

function clamp(v: number, max: number): number {
  return v < 0 ? 0 : v > max ? max : v;
}

/** `pos` lies strictly inside a non-empty range. */
function insideSelection(sel: SelectionSet, pos: number): boolean {
  for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i) && sel.from(i) < pos && pos < sel.to(i)) return true;
  return false;
}

/** `pos` is the edge of a non-empty range. */
function touchesSelection(sel: SelectionSet, pos: number): boolean {
  for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i) && (sel.from(i) === pos || sel.to(i) === pos)) return true;
  return false;
}

