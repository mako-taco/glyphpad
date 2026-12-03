// glyphpad/indent-guides (plan §8.9): a thin vertical line at each indent level, under the text.
import { EditorState, type EditorView, type Extension, type LayerSink, parseColor, renderLayer, type TextBuffer } from './index.js';

export interface IndentGuidesConfig {
  /** CSS hex color of the guides. */
  readonly color?: string;
  /** Lines scanned past a run of blank lines for the indent they continue. Default 200. */
  readonly maxBlankRun?: number;
}

/** Characters of a line that are scanned for its indent; deeper indents are drawn up to here. */
const MAX_INDENT_SCAN = 400;

/** @hot Indent of `line` in columns, or -1 when the line is blank. */
export function indentColumns(doc: TextBuffer, line: number, tabSize: number): number {
  const start = doc.lineStart(line);
  const end = Math.min(doc.lineEnd(line), start + MAX_INDENT_SCAN);
  let col = 0;
  for (let p = start; p < end; p++) {
    const c = doc.charCodeAt(p);
    if (c === 32) col++;
    else if (c === 9) col += tabSize - (col % tabSize);
    else if (c === 13) break;
    else return col;
  }
  return -1;
}

/** @cold Indent guides; blank lines continue the guides of the smaller indent around them, as in VS Code. */
export function indentGuides(config: IndentGuidesConfig = {}): Extension {
  const color = parseColor(config.color ?? '#80808059');
  const maxRun = config.maxBlankRun ?? 200;
  return renderLayer.of({
    under: true,
    /** @hot */
    build(view: EditorView, sink: LayerSink, first: number, last: number): void {
      const state = view.state;
      const doc = state.doc;
      const tab = state.tabSize;
      const unit = indentUnitColumns(state, tab);
      const w = Math.max(1, Math.round(view.metrics.dpr)) | 0;
      const h = view.metrics.lineH | 0;
      // Indent of the last non-blank line above, for blank runs.
      let above = 0;
      for (let l = first - 1; l >= 0 && l >= first - maxRun; l--) {
        const ind = indentColumns(doc, l, tab);
        if (ind >= 0) {
          above = ind;
          break;
        }
      }
      let below = -1;
      let belowLine = -1;
      for (let l = first; l <= last; l++) {
        let ind = indentColumns(doc, l, tab);
        if (ind < 0) {
          if (belowLine < l) {
            below = 0;
            belowLine = doc.lineCount;
            for (let k = l + 1; k < doc.lineCount && k <= l + maxRun; k++) {
              const b = indentColumns(doc, k, tab);
              if (b >= 0) {
                below = b;
                belowLine = k;
                break;
              }
            }
          }
          ind = Math.min(above, below);
        } else above = ind;
        for (let c = 0; c < ind; c += unit) sink.box(l, c, 0, 0, w, h, color);
      }
    },
  });
}

/** @hot Width of one indent level in columns. */
function indentUnitColumns(state: EditorState, tab: number): number {
  const u = state.facet(EditorState.indentUnit);
  return u === '\t' ? tab : Math.max(1, u.length);
}
