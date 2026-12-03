// glyphpad/occurrences (plan §8.9): highlights the other occurrences of the selected text, or of
// the word at the cursor, in the visible lines (VS Code's selection and occurrence highlight).
import {
  charClass,
  CLASS_WORD,
  EditorState,
  type EditorView,
  type Extension,
  type LayerSink,
  parseColor,
  renderLayer,
  type RenderLayer,
  type TextBuffer,
} from './index.js';

export interface OccurrencesConfig {
  /** CSS hex background of the occurrences. */
  readonly color?: string;
  /** Also highlight the word at an empty cursor, whole words only. Default true. */
  readonly wordAtCursor?: boolean;
  /** Longest selection that is searched for. Default 200 characters. */
  readonly maxLength?: number;
  /** Characters of a line that are searched. Default 2,000. */
  readonly maxLineScan?: number;
}

/** @hot Whether `doc[a, a + len)` equals `doc[b, b + len)`. */
function sameText(doc: TextBuffer, a: number, b: number, len: number): boolean {
  for (let i = 0; i < len; i++) if (doc.charCodeAt(a + i) !== doc.charCodeAt(b + i)) return false;
  return true;
}

/** Finds and draws occurrences; the needle is a range of the document, so nothing is copied. */
class OccurrenceLayer implements RenderLayer {
  readonly under = true;
  // The needle of the last build: [from, from + len), whole words or not.
  private _from = 0;
  private _len = 0;
  private _whole = false;

  constructor(
    private readonly _color: number,
    private readonly _word: boolean,
    private readonly _maxLen: number,
    private readonly _maxScan: number,
  ) {}

  /** @hot */
  build(view: EditorView, sink: LayerSink, first: number, last: number): void {
    const state = view.state;
    if (!this._needle(state)) return;
    const doc = state.doc;
    const from = this._from;
    const len = this._len;
    const whole = this._whole;
    const words = state.facet(EditorState.wordChars);
    const head = doc.charCodeAt(from);
    for (let l = first; l <= last; l++) {
      const start = doc.lineStart(l);
      const stop = Math.min(doc.lineEnd(l), start + this._maxScan) - len;
      for (let p = start; p <= stop; p++) {
        if (doc.charCodeAt(p) !== head || (p === from && !whole) || !sameText(doc, p, from, len)) continue;
        if (whole && ((p > 0 && charClass(doc.charCodeAt(p - 1), words) === CLASS_WORD) || (p + len < doc.length && charClass(doc.charCodeAt(p + len), words) === CLASS_WORD))) continue;
        sink.range(p, p + len, this._color);
        p += len - 1;
      }
    }
  }

  /** @hot Picks the needle from the main selection; false when there is none. */
  private _needle(state: EditorState): boolean {
    const sel = state.selection;
    const main = sel.main;
    const doc = state.doc;
    const from = sel.from(main);
    const to = sel.to(main);
    if (from !== to) {
      if (to - from > this._maxLen || doc.lineNumberAt(from) !== doc.lineNumberAt(to)) return false;
      // Whitespace-only selections highlight nothing, as in VS Code.
      let blank = true;
      for (let p = from; p < to && blank; p++) blank = charClass(doc.charCodeAt(p), '') === 0;
      if (blank) return false;
      this._from = from;
      this._len = to - from;
      this._whole = false;
      return true;
    }
    if (!this._word || sel.count > 1) return false;
    const words = state.facet(EditorState.wordChars);
    let a = from;
    let b = from;
    while (a > 0 && charClass(doc.charCodeAt(a - 1), words) === CLASS_WORD) a--;
    while (b < doc.length && charClass(doc.charCodeAt(b), words) === CLASS_WORD) b++;
    if (a === b || b - a > this._maxLen) return false;
    this._from = a;
    this._len = b - a;
    this._whole = true;
    return true;
  }
}

/** @cold Highlights the occurrences of the selection, or of the word at the cursor, in view. */
export function highlightOccurrences(config: OccurrencesConfig = {}): Extension {
  return renderLayer.of(
    new OccurrenceLayer(parseColor(config.color ?? '#80808038'), config.wordAtCursor !== false, config.maxLength ?? 200, config.maxLineScan ?? 2000),
  );
}
