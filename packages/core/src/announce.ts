// glyphpad/announce (plan §15): an `aria-live` region that tells screen-reader users what the
// canvas shows but the input element doesn't: cursor counts, the position after a jump, and undo or
// redo. Plugins add their own messages with `announce(view, text)`.
import { type EditorView, type Extension, Transaction, ViewPlugin, type ViewUpdate } from './index.js';

const HIDDEN = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0';

class Announcer {
  readonly region: HTMLDivElement;
  private _cursors: number;
  private _clear = 0;

  constructor(private readonly _view: EditorView) {
    const r = document.createElement('div');
    r.className = 'glyphpad-announce';
    r.setAttribute('role', 'status');
    r.setAttribute('aria-live', 'polite');
    r.setAttribute('aria-atomic', 'true');
    r.style.cssText = HIDDEN;
    _view.dom.appendChild(r);
    this.region = r;
    this._cursors = _view.state.selection.count;
  }

  /** Replaces the region's text, so the same message twice is read twice. */
  say(text: string): void {
    clearTimeout(this._clear);
    this.region.textContent = '';
    // A new text node in a later task is what screen readers pick up reliably.
    setTimeout(() => {
      this.region.textContent = text;
      this._clear = setTimeout(() => (this.region.textContent = ''), 5000) as unknown as number;
    }, 30);
  }

  update(u: ViewUpdate): void {
    if (!u.selectionSet && !u.docChanged) return;
    const state = u.state;
    const sel = state.selection;
    let history = '';
    let jump = false;
    for (const tr of u.transactions) {
      const ev = tr.annotation(Transaction.userEvent) ?? '';
      if (ev === 'undo' || ev === 'redo' || ev === 'select.undo' || ev === 'select.redo') history = ev.endsWith('undo') ? 'Undo' : 'Redo';
      else if (ev.startsWith('select.search') || ev.startsWith('command.') || ev === 'select.goto') jump = true;
    }
    const count = sel.count;
    if (history) {
      this.say(history);
    } else if (count !== this._cursors) {
      this.say(count === 1 ? 'One cursor' : `${count} cursors`);
    } else if (jump && !u.docChanged) {
      const head = sel.from(sel.main);
      const line = state.doc.lineNumberAt(head);
      const text = state.sliceDoc(state.doc.lineStart(line), state.doc.lineEnd(line)).trim();
      this.say(`Line ${line + 1}, column ${head - state.doc.lineStart(line) + 1}${text ? `: ${text.slice(0, 80)}` : ''}`);
    }
    this._cursors = count;
  }

  destroy(): void {
    clearTimeout(this._clear);
    this.region.remove();
  }
}

const plugin = ViewPlugin.define((view) => new Announcer(view));

/** The live region; include it once (`basicSetup` does). */
export const announcements: Extension = plugin;

/** @cold Reads `text` to screen-reader users through the live region (needs `announcements`). */
export function announce(view: EditorView, text: string): void {
  view.plugin(plugin)?.say(text);
}
