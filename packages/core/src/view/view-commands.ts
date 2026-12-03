import { moveBox } from '../commands/box.js';
import { commands, type CommandInfo, type CommandTarget } from '../commands/command.js';
import { insertText } from '../commands/editing.js';
import { builtinCommands } from '../commands/registry.js';
import { clearSecondaryCursors, collapseSelection, cursorMove } from '../commands/selection.js';
import type { EditorState } from '../state/transaction.js';
import { copyLinesPayload, copyPayload, cutSpec, pasteSpec, type ClipboardPayload } from './clipboard.js';
import type { EditorView } from './editor-view.js';
import { cancelHandlers } from './input-hooks.js';
import { lastCopied, rememberCopy } from './input.js';

// The view-level part of the command catalog (plan §10): commands that need a viewport, focus or
// the clipboard. They run on an EditorView; given a plain `{state, dispatch}` target they return
// false. `view.commands` resolves ids over plugin registrations, these and the headless catalog.

type ViewRun = (view: EditorView, args?: unknown) => boolean;

function isView(t: CommandTarget): t is EditorView {
  return typeof (t as Partial<EditorView>).scrollIntoView === 'function' && 'inputTarget' in t;
}

function viewCommand(id: string, title: string, category: string, run: ViewRun, isEnabled?: (state: EditorState) => boolean): CommandInfo {
  const info: CommandInfo = { id: `editor.${id}`, title, category, run: (t, args) => isView(t) && run(t, args) };
  return isEnabled ? { ...info, isEnabled } : info;
}

const writable = (s: EditorState) => !s.readOnly;

function scrollLines(view: EditorView, lines: number): boolean {
  const before = view.scrollTop;
  view.scrollTo({ top: Math.max(0, Math.min(view.maxScrollTop, before + lines * view.lineHeight)) });
  return true;
}

function pageLines(view: EditorView): number {
  return Math.max(1, view.visibleLineCount - 1);
}

function pageMove(view: EditorView, dir: number, select: boolean): boolean {
  const lines = pageLines(view);
  scrollLines(view, dir * lines);
  return cursorMove(view, { to: dir < 0 ? 'up' : 'down', count: lines, select });
}

/** `which`: 0 top, 1 middle, 2 bottom fully visible line; keeps the cursor's x position. */
function viewportMove(view: EditorView, which: number, select: boolean): boolean {
  const lh = view.lineHeight;
  const doc = view.state.doc;
  const first = Math.min(doc.lineCount - 1, Math.ceil(view.scrollTop / lh - 0.01));
  const last = Math.max(first, Math.min(doc.lineCount - 1, Math.floor((view.scrollTop + view.visibleLineCount * lh) / lh + 0.01) - 1));
  const line = which === 0 ? first : which === 2 ? last : Math.floor((first + last) / 2);
  const sel = view.state.selection;
  const head = sel.head(sel.main);
  const x = view.coordsAtPos(head).left;
  const y = view.coordsAtPos(0).top + (line + 0.5) * lh;
  const pos = view.posAtCoords({ x, y });
  if (pos === head && sel.count === 1) return false;
  view.dispatch({ selection: { anchor: select ? sel.anchor(sel.main) : pos, head: pos }, userEvent: 'select', scrollIntoView: true });
  return true;
}

function writeClipboard(view: EditorView, p: ClipboardPayload, cut: boolean): boolean {
  rememberCopy(p);
  void globalThis.navigator?.clipboard?.writeText(p.text).catch(() => undefined);
  if (cut) view.dispatch(cutSpec(view.state, p));
  return true;
}

export interface ScrollToLineArgs {
  readonly line: number;
  /** Where the line lands. Default 'center'. */
  readonly align?: 'top' | 'center' | 'bottom';
}

export interface TypeArgs {
  readonly text: string;
}

export const viewCommands: readonly CommandInfo[] = [
  viewCommand('scrollLineUp', 'Scroll Line Up', 'view', (v) => scrollLines(v, -1)),
  viewCommand('scrollLineDown', 'Scroll Line Down', 'view', (v) => scrollLines(v, 1)),
  viewCommand('scrollPageUp', 'Scroll Page Up', 'view', (v) => scrollLines(v, -pageLines(v))),
  viewCommand('scrollPageDown', 'Scroll Page Down', 'view', (v) => scrollLines(v, pageLines(v))),
  viewCommand('cursorPageUp', 'Cursor Page Up', 'cursor', (v) => pageMove(v, -1, false)),
  viewCommand('cursorPageDown', 'Cursor Page Down', 'cursor', (v) => pageMove(v, 1, false)),
  viewCommand('selectPageUp', 'Select Page Up', 'cursor', (v) => pageMove(v, -1, true)),
  viewCommand('selectPageDown', 'Select Page Down', 'cursor', (v) => pageMove(v, 1, true)),
  viewCommand('boxSelectPageUp', 'Column Select Page Up', 'selection', (v) => moveBox(v, -pageLines(v), 0, 'editor.boxSelectPageUp')),
  viewCommand('boxSelectPageDown', 'Column Select Page Down', 'selection', (v) => moveBox(v, pageLines(v), 0, 'editor.boxSelectPageDown')),
  viewCommand('scrollToLine', 'Scroll to Line', 'view', (v, args) => {
    const a = args as ScrollToLineArgs | undefined;
    if (!a || !(a.line >= 0)) return false;
    const doc = v.state.doc;
    const line = Math.min(doc.lineCount - 1, Math.floor(a.line));
    const top = v.rowOfLine(line) * v.lineHeight;
    const h = v.visibleLineCount * v.lineHeight;
    const at = a.align ?? 'center';
    v.scrollTo({ top: at === 'top' ? top : at === 'bottom' ? top + v.lineHeight - h : top - (h - v.lineHeight) / 2 });
    return true;
  }),
  viewCommand('revealCursor', 'Reveal Cursor', 'view', (v) => {
    const sel = v.state.selection;
    v.scrollIntoView(sel.head(sel.main), { y: 'center' });
    return true;
  }),
  viewCommand('type', 'Type', 'edit', (v, args) => {
    const a = args as TypeArgs | undefined;
    return !!a && typeof a.text === 'string' && a.text.length > 0 && insertText(v, { text: a.text });
  }, writable),
  viewCommand('cancel', 'Cancel', 'selection', (v) => {
    const handlers = v.state.facet(cancelHandlers);
    for (let i = 0; i < handlers.length; i++) if (handlers[i]!(v)) return true;
    if (v.state.selection.count > 1) return clearSecondaryCursors(v);
    const sel = v.state.selection;
    if (!sel.isEmpty(sel.main)) return collapseSelection(v);
    return false;
  }),
  viewCommand('focus', 'Focus Editor', 'view', (v) => {
    v.focus();
    return true;
  }),
  viewCommand('blur', 'Leave Editor', 'view', (v) => {
    v.blur();
    return true;
  }),
  viewCommand('zoomIn', 'Increase Font Size', 'view', (v) => (v.setFontSize(v.fontSize + 1), true)),
  viewCommand('zoomOut', 'Decrease Font Size', 'view', (v) => (v.setFontSize(v.fontSize - 1), true)),
  viewCommand('zoomReset', 'Reset Font Size', 'view', (v) => (v.setFontSize(v.baseFontSize), true)),
  viewCommand('toggleTabFocusMode', 'Toggle Tab Key Moves Focus', 'view', (v) => {
    v.tabFocusMode = !v.tabFocusMode;
    return true;
  }),
  viewCommand('cursorTopOfViewport', 'Cursor to Top of Viewport', 'cursor', (v) => viewportMove(v, 0, false)),
  viewCommand('cursorMiddleOfViewport', 'Cursor to Middle of Viewport', 'cursor', (v) => viewportMove(v, 1, false)),
  viewCommand('cursorBottomOfViewport', 'Cursor to Bottom of Viewport', 'cursor', (v) => viewportMove(v, 2, false)),
  viewCommand('selectTopOfViewport', 'Select to Top of Viewport', 'cursor', (v) => viewportMove(v, 0, true)),
  viewCommand('selectMiddleOfViewport', 'Select to Middle of Viewport', 'cursor', (v) => viewportMove(v, 1, true)),
  viewCommand('selectBottomOfViewport', 'Select to Bottom of Viewport', 'cursor', (v) => viewportMove(v, 2, true)),
  viewCommand('copy', 'Copy', 'clipboard', (v) => writeClipboard(v, copyPayload(v.state), false)),
  viewCommand('cut', 'Cut', 'clipboard', (v) => writeClipboard(v, copyPayload(v.state), true), writable),
  viewCommand('copyLine', 'Copy Line', 'clipboard', (v) => writeClipboard(v, copyLinesPayload(v.state), false)),
  viewCommand('cutLine', 'Cut Line', 'clipboard', (v) => writeClipboard(v, copyLinesPayload(v.state), true), writable),
  viewCommand('paste', 'Paste', 'clipboard', (v) => {
    const clip = globalThis.navigator?.clipboard;
    if (!clip?.readText) return false;
    clip.readText().then(
      (text) => {
        const last = lastCopied();
        const spec = pasteSpec(v.state, text, last && last.text === text ? last : null);
        if (spec && !v.state.readOnly) v.dispatch(spec);
      },
      () => undefined,
    );
    return true;
  }, writable),
];

const viewById = new Map(viewCommands.map((c) => [c.id, c]));
const builtinById = new Map(builtinCommands.map((c) => [c.id, c]));

export type CommandChangeListener = () => void;

/** `view.commands`: lookup, metadata and change notification over every command a view can run. */
export class ViewCommandRegistry {
  private readonly _view: EditorView;
  private readonly _handles: string[] = [];
  private readonly _handleOf = new Map<string, number>();
  private readonly _listeners: CommandChangeListener[] = [];
  private _registered: ReadonlyMap<string, CommandInfo>;

  constructor(view: EditorView) {
    this._view = view;
    this._registered = view.state.facet(commands);
  }

  /** The command for `id`: plugin registrations first, then view commands, then the headless catalog. */
  get(id: string): CommandInfo | undefined {
    return this._view.state.facet(commands).get(id) ?? viewById.get(id) ?? builtinById.get(id);
  }

  /** Every command the view can run. Cold. */
  list(): CommandInfo[] {
    const out = new Map(builtinById);
    for (const [id, c] of viewById) out.set(id, c);
    for (const [id, c] of this._view.state.facet(commands)) out.set(id, c);
    return [...out.values()];
  }

  /**
   * A stable integer handle for `id`, so binding layers can run commands without string lookups
   * per keystroke. The handle stays valid when the command is registered later.
   */
  resolve(id: string): number {
    let h = this._handleOf.get(id);
    if (h === undefined) {
      h = this._handles.length;
      this._handles.push(id);
      this._handleOf.set(id, h);
    }
    return h;
  }

  /** The id behind a handle. */
  idOf(handle: number): string | undefined {
    return this._handles[handle];
  }

  isEnabled(id: string | number): boolean {
    const c = this.get(typeof id === 'number' ? (this._handles[id] ?? '') : id);
    return !!c && (!c.isEnabled || c.isEnabled(this._view.state));
  }

  /** Runs a command; false when it's unknown, disabled or didn't apply. */
  exec(id: string | number, args?: unknown): boolean {
    const view = this._view;
    const c = this.get(typeof id === 'number' ? (this._handles[id] ?? '') : id);
    if (!c || (c.isEnabled && !c.isEnabled(view.state))) return false;
    return c.run(view, args);
  }

  /** Calls `fn` when plugins add or remove commands (the `commands` facet changed). */
  onChange(fn: CommandChangeListener): () => void {
    this._listeners.push(fn);
    return () => {
      const i = this._listeners.indexOf(fn);
      if (i >= 0) this._listeners.splice(i, 1);
    };
  }

  /** @internal Called by the view after each update. */
  _check(): void {
    const next = this._view.state.facet(commands);
    if (next === this._registered) return;
    this._registered = next;
    for (const fn of this._listeners.slice()) fn();
  }
}
