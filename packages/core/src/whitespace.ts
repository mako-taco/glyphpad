// glyphpad/whitespace (plan §8.9): marks spaces and tabs, drawn as rectangles under the text.
import { cellColumnAt, type EditorView, type Extension, type LayerSink, parseColor, renderLayer } from './index.js';

export interface WhitespaceConfig {
  /**
   * Which whitespace is marked, as VS Code's `renderWhitespace`: every space and tab, only trailing
   * whitespace, or only whitespace inside a selection. Default `'all'`.
   */
  readonly mode?: 'all' | 'trailing' | 'selection';
  /** CSS hex color of the marks. */
  readonly color?: string;
}

const MODE_ALL = 0;
const MODE_TRAILING = 1;
const MODE_SELECTION = 2;

/** Characters of a line that are scanned; whitespace further right isn't marked. */
const MAX_SCAN = 2000;

/** @cold Marks spaces with a centered dot and tabs with a line across the tab's cells. */
export function highlightWhitespace(config: WhitespaceConfig = {}): Extension {
  const mode = config.mode === 'trailing' ? MODE_TRAILING : config.mode === 'selection' ? MODE_SELECTION : MODE_ALL;
  const color = parseColor(config.color ?? '#80808080');
  return renderLayer.of({
    under: true,
    /** @hot */
    build(view: EditorView, sink: LayerSink, first: number, last: number): void {
      const state = view.state;
      const doc = state.doc;
      const sel = state.selection;
      const tab = state.tabSize;
      const m = view.metrics;
      const dot = Math.max(1, Math.round(m.dpr * 2)) | 0;
      const thin = Math.max(1, Math.round(m.dpr)) | 0;
      const dx = ((m.cellW - dot) / 2) | 0;
      const dy = ((m.lineH - dot) / 2) | 0;
      const ty = ((m.lineH - thin) / 2) | 0;
      const pad = (m.cellW / 4) | 0;
      let r = 0;
      for (let l = first; l <= last; l++) {
        const start = doc.lineStart(l);
        let end = doc.lineEnd(l);
        if (end > start && doc.charCodeAt(end - 1) === 13) end--;
        const stop = Math.min(end, start + MAX_SCAN);
        let from = start;
        if (mode === MODE_TRAILING) {
          from = end;
          while (from > start && isSpace(doc.charCodeAt(from - 1))) from--;
          if (from >= stop) continue;
        }
        let col = 0;
        for (let p = start; p < stop; p++) {
          const c = doc.charCodeAt(p);
          if (c === 9) {
            const w = tab - (col % tab);
            if (p >= from && (mode !== MODE_SELECTION || inSelection(sel, p, r))) {
              sink.box(l, col, pad, ty, (w * m.cellW - 2 * pad) | 0, thin, color);
            }
            col += w;
          } else if (c === 32) {
            if (p >= from && (mode !== MODE_SELECTION || inSelection(sel, p, r))) sink.box(l, col, dx, dy, dot, dot, color);
            col++;
          } else if (c < 0x80) col++;
          else col = cellColumnAt(doc, start, p + 1, tab);
          if (mode === MODE_SELECTION) r = rangeAt(sel, p, r);
        }
      }
    },
  });
}

/** @hot */
function isSpace(c: number): boolean {
  return c === 32 || c === 9;
}

/** Selection ranges, as the borrowed accessor `state.selection` gives them. */
interface Ranges {
  readonly count: number;
  from(i: number): number;
  to(i: number): number;
}

/** @hot The first range, at or after `r`, that doesn't end before `pos` (ranges are sorted). */
function rangeAt(sel: Ranges, pos: number, r: number): number {
  while (r < sel.count && sel.to(r) <= pos) r++;
  return r;
}

/** @hot Whether `pos` is inside a range, searching from range `r`. */
function inSelection(sel: Ranges, pos: number, r: number): boolean {
  r = rangeAt(sel, pos, r);
  return r < sel.count && sel.from(r) <= pos;
}
