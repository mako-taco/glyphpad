import type { ChangeSpec } from '../state/change-set.js';
import { SelectionBuilder, SelectionSet } from '../state/selection.js';
import { Transaction } from '../state/transaction.js';
import { CLIPBOARD_MIME, copyPayload, cutSpec, pasteSpec, readPayload, type ClipboardPayload } from './clipboard.js';
import { detectPlatform } from './context-keys.js';
import type { EditorView } from './editor-view.js';
import {
  COMPOSITION_END,
  COMPOSITION_START,
  COMPOSITION_UPDATE,
  CompositionScratch,
  inputHooks,
  inputIntents,
  KeyInfoScratch,
  nativeSelectionSync,
} from './input-hooks.js';

// The hidden textarea (plan §13). It holds a context window of the document around the main
// cursor (a few lines, capped for long lines) with the selection mirrored, so the platform's own
// caret movement, IME, spell check, dictation and screen readers work on real text. Edits never
// land in it directly: `beforeinput` intents are prevented and mapped to commands, and what can't
// be prevented (IME composition, intents without a mapping) is reconciled by diffing its value.
// Event-clock code (one call per DOM event): cold.

/** Lines of context above and below the main cursor's line. */
const CONTEXT_LINES = 2;
/** Characters of context on each side of the cursor in long lines. */
const CONTEXT_CHARS = 1000;
/** Selections longer than this aren't mirrored; the textarea holds a placeholder instead. */
const MAX_MIRRORED = 20_000;
const PLACEHOLDER = '\u00a0';

let isMac: boolean | undefined;

/**
 * Native caret motions that would stop at the edge of the context window instead of their real
 * target: the platform's document start/end keys and page keys. Unbound, they run these commands.
 * Returns the command id for `e`, or null.
 * @internal
 */
export function windowEdgeMotion(e: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>, mac: boolean): string | null {
  if (e.altKey) return null;
  const sel = e.shiftKey ? 'select' : 'cursor';
  // macOS: Cmd+Up/Down. Elsewhere: Ctrl+Home/End.
  const docKeys = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (docKeys) {
    const k = mac ? e.key : e.key === 'Home' ? 'ArrowUp' : e.key === 'End' ? 'ArrowDown' : '';
    if (k === 'ArrowUp') return `editor.${sel}DocStart`;
    if (k === 'ArrowDown') return `editor.${sel}DocEnd`;
    return null;
  }
  if (e.ctrlKey || e.metaKey) return null;
  if (e.key === 'PageUp') return `editor.${sel}PageUp`;
  if (e.key === 'PageDown') return `editor.${sel}PageDown`;
  return null;
}

/** Intents the browser applies to the textarea itself; the core reconciles their result. */
const NATIVE_INTENTS = new Set(['insertCompositionText', 'deleteCompositionText', 'insertFromComposition', 'deleteByComposition']);

/** The changed region between two strings: `a[from, toA)` became `b[from, toB)`. */
export interface TextDiff {
  from: number;
  toA: number;
  toB: number;
}

/** Common prefix and suffix of `a` and `b`, never splitting a surrogate pair. */
export function diffText(a: string, b: string): TextDiff {
  const n = Math.min(a.length, b.length);
  let from = 0;
  while (from < n && a.charCodeAt(from) === b.charCodeAt(from)) from++;
  if (from > 0 && from < n && isLowSurrogate(a.charCodeAt(from))) from--;
  let s = 0;
  while (s < n - from && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  if (s > 0 && isLowSurrogate(a.charCodeAt(a.length - s))) s--;
  return { from, toA: a.length - s, toB: b.length - s };
}

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

let lastCopy: ClipboardPayload | null = null;

/** @internal The private clipboard payload of this page's last copy (async clipboard API fallback). */
export function lastCopied(): ClipboardPayload | null {
  return lastCopy;
}

/** @internal */
export function rememberCopy(p: ClipboardPayload): void {
  lastCopy = p;
}

export class InputController {
  readonly textarea: HTMLTextAreaElement;
  /** An IME composition is in progress. */
  composing = false;
  /** Document range of the composing text (preview), valid while composing. */
  compFrom = 0;
  compTo = 0;

  private readonly _view: EditorView;
  private _winFrom = 0;
  private _value = '';
  private _selStart = 0;
  private _selEnd = 0;
  private _placeholder = false;
  /** The context window covers the whole document. */
  private _whole = true;
  /** The value is padded (empty window): offsets past the window clamp to its end. */
  private _winLen = 0;
  private _dirty = true;
  /** Document of the current window (null: none written yet). */
  private _winDoc: unknown = null;
  private _seeding = false;
  private readonly _key = new KeyInfoScratch();
  private readonly _comp = new CompositionScratch();
  private _compBase = '';
  private _compPrev = '';
  private _compWin = 0;
  private _compSel: SelectionSet | null = null;

  constructor(view: EditorView) {
    this._view = view;
    const t = document.createElement('textarea');
    t.className = 'glyphpad-input';
    t.setAttribute('autocapitalize', 'off');
    t.setAttribute('autocomplete', 'off');
    t.setAttribute('autocorrect', 'off');
    t.setAttribute('spellcheck', 'false');
    t.setAttribute('wrap', 'off');
    t.setAttribute('role', 'textbox');
    t.setAttribute('aria-multiline', 'true');
    t.setAttribute('aria-roledescription', 'code editor');
    t.setAttribute('aria-label', 'Editor content');
    t.style.cssText =
      'position:absolute;left:0;top:0;margin:0;padding:0;border:0;outline:none;resize:none;overflow:hidden;' +
      'white-space:pre;opacity:0;color:transparent;background:transparent;caret-color:transparent;pointer-events:none;' +
      'z-index:-1;min-width:1px;min-height:1px';
    this.textarea = t;
  }

  /** @cold Registers the textarea's listeners through `listen` (removed on destroy). */
  attach(listen: (target: EventTarget, type: string, fn: (e: Event) => void) => void): void {
    const t = this.textarea;
    listen(t, 'keydown', (e) => this._onKey(e as KeyboardEvent, true));
    listen(t, 'keyup', (e) => this._onKey(e as KeyboardEvent, false));
    listen(t, 'beforeinput', (e) => this._onBeforeInput(e as InputEvent));
    listen(t, 'input', (e) => this._onInput(e as InputEvent));
    listen(t, 'compositionstart', (e) => this._onCompositionStart(e as CompositionEvent));
    listen(t, 'compositionupdate', () => undefined);
    listen(t, 'compositionend', (e) => this._onCompositionEnd(e as CompositionEvent));
    listen(t, 'focus', (e) => this._onFocus(e as FocusEvent, true));
    listen(t, 'blur', (e) => this._onFocus(e as FocusEvent, false));
    listen(t, 'copy', (e) => this._onClipboard(e as ClipboardEvent, false));
    listen(t, 'cut', (e) => this._onClipboard(e as ClipboardEvent, true));
    listen(t, 'paste', (e) => this._onPaste(e as ClipboardEvent));
    listen(t, 'selectionchange', () => this._onSelectionChange());
    listen(t, 'select', () => this._onSelectionChange());
    listen(document, 'selectionchange', () => this._onSelectionChange());
  }

  get focused(): boolean {
    return document.activeElement === this.textarea;
  }

  /** The window must be rewritten (document, selection or scroll changed). */
  markDirty(): void {
    this._dirty = true;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  /** @cold Writes the context window, selection and position to the textarea when they changed. */
  flush(): void {
    if (!this._dirty || this.composing) return;
    this._dirty = false;
    const view = this._view;
    const state = view.state;
    const doc = state.doc;
    const sel = state.selection;
    const main = sel.main;
    const anchor = sel.anchor(main);
    const head = sel.head(main);
    const selFrom = Math.min(anchor, head);
    const selTo = Math.max(anchor, head);
    const t = this.textarea;
    if (this._keepWindow(selFrom, selTo)) {
      // Same document and the selection is inside the window: rewriting it would reset the
      // textarea's goal column for native up/down movement.
      const s0 = anchor - this._winFrom;
      const s1 = head - this._winFrom;
      this._selStart = Math.min(s0, s1);
      this._selEnd = Math.max(s0, s1);
      const dir = s1 < s0 ? 'backward' : 'forward';
      if (t.selectionStart !== this._selStart || t.selectionEnd !== this._selEnd || t.selectionDirection !== dir) t.setSelectionRange(this._selStart, this._selEnd, dir);
      this._place(this._winFrom);
      return;
    }

    let value: string;
    let winFrom: number;
    let s0: number;
    let s1: number;
    if (selTo - selFrom > MAX_MIRRORED) {
      // Too large to mirror: a selected placeholder still enables the platform's copy and cut.
      this._placeholder = true;
      winFrom = doc.lineStart(doc.lineNumberAt(head));
      value = PLACEHOLDER;
      s0 = 0;
      s1 = 1;
      this._winLen = 0;
      this._whole = false;
    } else {
      this._placeholder = false;
      const lineA = Math.max(0, doc.lineNumberAt(selFrom) - CONTEXT_LINES);
      const lineB = Math.min(doc.lineCount - 1, doc.lineNumberAt(selTo) + CONTEXT_LINES);
      let from = Math.max(doc.lineStart(lineA), selFrom - CONTEXT_CHARS);
      let to = Math.min(doc.lineEnd(lineB), selTo + CONTEXT_CHARS);
      if (from > 0 && isLowSurrogate(doc.sliceString(from, from + 1).charCodeAt(0))) from--;
      if (to < doc.length && isLowSurrogate(doc.sliceString(to, to + 1).charCodeAt(0))) to++;
      winFrom = from;
      value = doc.sliceString(from, to);
      this._winLen = value.length;
      this._whole = from === 0 && to === doc.length;
      // An empty value can't hold the native undo seed (see `_seed`).
      if (value.length === 0) value = ' ';
      s0 = anchor - from;
      s1 = head - from;
    }
    this._winFrom = winFrom;
    this._winDoc = doc;
    const valueChanged = value !== this._value || t.value !== value;
    if (valueChanged) {
      t.value = value;
      this._value = value;
    }
    const start = Math.min(s0, s1);
    const end = Math.max(s0, s1);
    const dir = s1 < s0 ? 'backward' : 'forward';
    this._selStart = start;
    this._selEnd = end;
    if (t.selectionStart !== start || t.selectionEnd !== end || t.selectionDirection !== dir) t.setSelectionRange(start, end, dir);
    this._place(winFrom);
    if (valueChanged && this.focused) this._seed();
  }

  /** @cold Whether the current window still serves a selection over `[from, to]`. */
  private _keepWindow(from: number, to: number): boolean {
    const doc = this._view.state.doc;
    if (this._winDoc !== doc || this._placeholder || this.textarea.value !== this._value) return false;
    const end = this._winFrom + this._winLen;
    if (from < this._winFrom || to > end) return false;
    // At least one line of context on each side, unless the window reaches the document edge.
    const top = this._winFrom === 0 || doc.lineNumberAt(from) > doc.lineNumberAt(this._winFrom);
    const bottom = end === doc.length || doc.lineNumberAt(to) < doc.lineNumberAt(end);
    return top && bottom;
  }

  /** @cold Positions the textarea so its text lines up with the editor grid (IME candidate windows). */
  private _place(winFrom: number): void {
    const view = this._view;
    const m = view.metrics;
    const doc = view.state.doc;
    const line = doc.lineNumberAt(winFrom);
    const c = view.coordsAtPos(winFrom);
    const t = this.textarea;
    const lineH = m.lineH / m.dpr;
    const cellW = m.cellW / m.dpr;
    const lines = Math.max(1, view.state.doc.lineNumberAt(Math.min(doc.length, winFrom + this._winLen)) - line + 1);
    t.style.left = `${c.left}px`;
    t.style.top = `${c.top}px`;
    t.style.width = `${Math.max(view.dom.clientWidth, (this._value.length + 2) * cellW)}px`;
    t.style.height = `${lines * lineH}px`;
    t.style.font = `${m.sizeCss}px ${m.family}`;
    t.style.lineHeight = `${lineH}px`;
    t.style.tabSize = String(view.state.tabSize);
  }

  /**
   * @cold Gives the textarea one native undo and one native redo entry without changing its value,
   * so the platform's undo and redo (keys, Edit menu) fire `historyUndo` / `historyRedo`, which are
   * prevented and mapped. Setting `value` clears the native stacks, so this runs after each write.
   */
  private _seed(): void {
    const t = this.textarea;
    const v = t.value;
    if (v.length === 0 || typeof document.execCommand !== 'function') return;
    const n = v.length;
    const a = n >= 2 && isLowSurrogate(v.charCodeAt(n - 1)) ? n - 2 : n - 1;
    const ch = v.slice(a, n);
    this._seeding = true;
    try {
      t.setSelectionRange(a, n);
      document.execCommand('insertText', false, ch);
      t.setSelectionRange(a, n);
      document.execCommand('insertText', false, ch);
      document.execCommand('undo');
    } finally {
      this._seeding = false;
    }
    if (t.value !== this._value) {
      // The browser didn't keep the value (no execCommand support for textareas): fall back.
      t.value = this._value;
    }
    t.setSelectionRange(this._selStart, this._selEnd, t.selectionDirection);
  }

  /** @cold Doc offset of a textarea offset. */
  private _docPos(offset: number): number {
    const o = offset > this._winLen ? this._winLen : offset;
    return Math.min(this._view.state.doc.length, this._winFrom + o);
  }

  // --- Events -------------------------------------------------------------------------------------

  /**
   * @cold Before handling an event: native caret movement whose `selectionchange` hasn't been
   * delivered yet (it's asynchronous) is applied first, then the window is rewritten if needed.
   */
  private _catchUp(): void {
    this._onSelectionChange();
    this.flush();
  }

  /** @cold */
  private _onKey(e: KeyboardEvent, down: boolean): void {
    if (down) this._catchUp();
    const view = this._view;
    const info = this._key.fill(e);
    const hooks = view.state.facet(inputHooks);
    for (let i = 0; i < hooks.length; i++) {
      const h = hooks[i]!;
      if (info.composing && !h.duringComposition) continue;
      const fn = down ? h.keydown : h.keyup;
      if (fn && fn.call(h, e, view, info)) {
        e.preventDefault();
        return;
      }
    }
    // The textarea only holds a few lines around the cursor, so the platform's own document and
    // page motions would stop at the edge of that window. Run the real motion instead.
    if (down && !info.composing && view.state.facet(nativeSelectionSync)) {
      isMac ??= detectPlatform() === 'mac';
      const id = windowEdgeMotion(e, isMac);
      if (id !== null) {
        e.preventDefault();
        view.exec(id);
      }
    }
  }

  /** @cold */
  private _onBeforeInput(e: InputEvent): void {
    if (this._seeding) return;
    const type = e.inputType;
    if (NATIVE_INTENTS.has(type)) return;
    if (!this.composing) this._catchUp();
    const view = this._view;
    const hooks = view.state.facet(inputHooks);
    for (let i = 0; i < hooks.length; i++) {
      const h = hooks[i]!;
      if (h.beforeinput && h.beforeinput(e, type, view)) {
        e.preventDefault();
        return;
      }
    }
    if (type === 'insertFromPaste' || type === 'deleteByCut' || type === 'insertFromPasteAsQuotation') {
      // Handled by the paste and cut events; reaching here means they weren't cancelable.
      e.preventDefault();
      return;
    }
    if (type.startsWith('format')) {
      e.preventDefault();
      return;
    }
    const id = view.state.facet(inputIntents).get(type);
    if (id === undefined) {
      if (Object.prototype.hasOwnProperty.call(DISABLED_CHECK, type)) e.preventDefault();
      // Unmapped intents (drop, transpose, spell-check replacement) edit the textarea; `input` reconciles.
      return;
    }
    if (!e.cancelable) return;
    e.preventDefault();
    this._dirty = true;
    if (type === 'insertText') {
      const text = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
      if (text.length === 0) return;
      const sel = view.state.selection;
      if (!view._handleInput(sel.from(sel.main), sel.to(sel.main), text)) view.exec(id, { text });
    } else view.exec(id);
    view.requestFrame();
  }

  /** @cold */
  private _onInput(_e: InputEvent): void {
    if (this._seeding) return;
    const t = this.textarea;
    if (this.composing) {
      this._preview(t.value);
      return;
    }
    if (t.value === this._value) return;
    // A native edit nobody prevented: apply the difference to the document.
    const view = this._view;
    const before = this._value;
    const after = t.value;
    this._value = after;
    if (this._placeholder || view.state.readOnly) {
      this._dirty = true;
      this.flush();
      return;
    }
    const d = diffText(before, after);
    const from = this._docPos(d.from);
    const to = this._docPos(d.toA);
    const insert = after.slice(d.from, d.toB);
    const newLength = view.state.doc.length - (to - from) + insert.length;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: Math.min(this._winFrom + t.selectionEnd, newLength) },
      userEvent: 'input.type',
      scrollIntoView: true,
    });
    this._dirty = true;
  }

  /** @cold */
  private _onCompositionStart(e: CompositionEvent): void {
    this._catchUp();
    const view = this._view;
    const t = this.textarea;
    this.composing = true;
    this._compBase = t.value;
    this._compPrev = t.value;
    this._compWin = this._winFrom;
    this._compSel = view.state.selection;
    const at = this._winFrom + Math.min(t.selectionStart, this._winLen);
    this.compFrom = this.compTo = at;
    this._hook(COMPOSITION_START, e.data ?? '');
    view._compositionChanged();
  }

  /** @cold Shows the composing text in the document as a preview transaction history ignores. */
  private _preview(value: string): void {
    if (value === this._compPrev) return;
    const view = this._view;
    const state = view.state;
    const t = this.textarea;
    const d = diffText(this._compPrev, value);
    const from = this._compWin + d.from;
    const to = this._compWin + d.toA;
    const insert = value.slice(d.from, d.toB);
    const delta = insert.length - (to - from);
    const sel = state.selection;
    const b = new SelectionBuilder();
    const caret = this._compWin + t.selectionEnd;
    for (let i = 0; i < sel.count; i++) {
      if (i === sel.main) b.add(caret);
      else b.add(mapPos(sel.anchor(i), from, to, delta), mapPos(sel.head(i), from, to, delta));
    }
    this._compPrev = value;
    const base = diffText(this._compBase, value);
    this.compFrom = this._compWin + base.from;
    this.compTo = this._compWin + base.toB;
    view.dispatch({ changes: { from, to, insert }, selection: b.finish(sel.main), annotations: Transaction.composition.of(true) });
    this._hook(COMPOSITION_UPDATE, value.slice(base.from, base.toB));
    view._compositionChanged();
  }

  /** @cold */
  private _onCompositionEnd(e: CompositionEvent): void {
    if (!this.composing) {
      this._dirty = true;
      return;
    }
    this._preview(this.textarea.value);
    this.commitComposition(true);
    this._hook(COMPOSITION_END, e.data ?? '');
  }

  /**
   * @cold Ends the composition: reverts the preview and commits the composed text as one
   * `input.type.compose` transaction, at every cursor when `replicate`.
   */
  commitComposition(replicate: boolean): void {
    if (!this.composing) return;
    const view = this._view;
    const base = this._compBase;
    const final = this._compPrev;
    const win = this._compWin;
    const caretInValue = this.textarea.selectionEnd;
    const original = this._compSel!;
    this.composing = false;
    this._compSel = null;
    const back = diffText(final, base);
    if (back.from !== back.toA || back.from !== back.toB) {
      view.dispatch({
        changes: { from: win + back.from, to: win + back.toA, insert: base.slice(back.from, back.toB) },
        selection: original,
        annotations: Transaction.composition.of(true),
      });
    }
    const d = diffText(base, final);
    if (d.from !== d.toA || d.from !== d.toB) {
      const state = view.state;
      if (!state.readOnly) {
        const insert = final.slice(d.from, d.toB);
        const cFrom = win + d.from;
        const cTo = win + d.toA;
        const sel = state.selection;
        const main = sel.main;
        const before = Math.max(0, sel.from(main) - cFrom);
        const after = Math.max(0, cTo - sel.to(main));
        const caret = Math.max(0, Math.min(insert.length, caretInValue - d.from));
        const changes: ChangeSpec[] = [];
        const b = new SelectionBuilder();
        let delta = 0;
        let lastEnd = 0;
        for (let i = 0; i < sel.count; i++) {
          if (!replicate && i !== main) {
            b.add(sel.anchor(i) + delta, sel.head(i) + delta);
            continue;
          }
          let from = i === main ? cFrom : Math.max(0, sel.from(i) - before);
          const to = i === main ? cTo : Math.min(state.doc.length, sel.to(i) + after);
          if (from < lastEnd) from = lastEnd;
          if (to < from) continue;
          changes.push({ from, to, insert });
          b.add(from + delta + caret);
          delta += insert.length - (to - from);
          lastEnd = to;
        }
        view.dispatch({ changes, selection: b.finish(main), userEvent: 'input.type.compose', scrollIntoView: true });
      }
    }
    this._dirty = true;
    view._compositionChanged();
  }

  /** @cold */
  private _hook(phase: number, data: string): void {
    const view = this._view;
    const info = this._comp;
    info.phase = phase;
    info.data = data;
    info.from = this.compFrom;
    info.to = this.compTo;
    const hooks = view.state.facet(inputHooks);
    for (let i = 0; i < hooks.length; i++) hooks[i]!.composition?.(info, view);
  }

  /** @cold */
  private _onFocus(e: FocusEvent, focus: boolean): void {
    const view = this._view;
    if (focus) {
      this._dirty = true;
      this.flush();
      this._seed();
    } else if (this.composing) this.commitComposition(true);
    view._focusChanged(focus);
    const hooks = view.state.facet(inputHooks);
    for (let i = 0; i < hooks.length; i++) {
      const h = hooks[i]!;
      const fn = focus ? h.focus : h.blur;
      fn?.call(h, e, view);
    }
  }

  /** @cold Native caret movement in the textarea becomes the editor selection. */
  private _onSelectionChange(): void {
    if (this._seeding || this.composing || this._placeholder || !this.focused) return;
    const t = this.textarea;
    const start = t.selectionStart;
    const end = t.selectionEnd;
    if (start === this._selStart && end === this._selEnd) return;
    if (t.value !== this._value) return;
    const view = this._view;
    if (!view.state.facet(nativeSelectionSync)) {
      t.setSelectionRange(this._selStart, this._selEnd);
      return;
    }
    this._selStart = start;
    this._selEnd = end;
    let anchor: number;
    let head: number;
    if (start === 0 && end === t.value.length && end > 0 && !this._whole) {
      // The platform's select-all selects the textarea's window; it means the whole document.
      anchor = 0;
      head = view.state.doc.length;
    } else {
      const back = t.selectionDirection === 'backward';
      anchor = this._docPos(back ? end : start);
      head = this._docPos(back ? start : end);
    }
    view.dispatch({ selection: { anchor, head }, userEvent: 'select.native', scrollIntoView: true });
    this._dirty = true;
  }

  /** @cold */
  private _onClipboard(e: ClipboardEvent, cut: boolean): void {
    this._catchUp();
    const view = this._view;
    const data = e.clipboardData;
    if (!data) return;
    const payload = copyPayload(view.state);
    e.preventDefault();
    data.setData('text/plain', payload.text);
    data.setData(CLIPBOARD_MIME, JSON.stringify(payload));
    lastCopy = payload;
    if (cut && !view.state.readOnly) {
      view.dispatch(cutSpec(view.state, payload));
      this._dirty = true;
    }
  }

  /** @cold */
  private _onPaste(e: ClipboardEvent): void {
    this._catchUp();
    const view = this._view;
    const data = e.clipboardData;
    if (!data) return;
    e.preventDefault();
    if (view.state.readOnly) return;
    const text = data.getData('text/plain');
    const payload = readPayload(data.getData(CLIPBOARD_MIME), text) ?? (lastCopy && lastCopy.text === text ? lastCopy : null);
    const spec = pasteSpec(view.state, text, payload);
    if (spec) view.dispatch(spec);
    this._dirty = true;
  }
}

/** Intents that are prevented even when unmapped (a disabled mapping must not edit the textarea). */
const DISABLED_CHECK: Readonly<Record<string, true>> = {
  insertText: true,
  insertLineBreak: true,
  insertParagraph: true,
  deleteContentBackward: true,
  deleteContentForward: true,
  deleteWordBackward: true,
  deleteWordForward: true,
  deleteSoftLineBackward: true,
  deleteHardLineBackward: true,
  deleteSoftLineForward: true,
  deleteHardLineForward: true,
  historyUndo: true,
  historyRedo: true,
};

function mapPos(p: number, from: number, to: number, delta: number): number {
  return p < from ? p : p >= to ? p + delta : from;
}
