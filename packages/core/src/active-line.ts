// glyphpad/active-line (plan §8.9): a background on every line that holds a cursor.
import { type EditorView, type Extension, type LayerSink, parseColor, renderLayer } from './index.js';

export interface ActiveLineConfig {
  /** CSS hex color of the background; translucent, so it works on light and dark themes. */
  readonly color?: string;
  /** Also highlight lines whose selection range isn't empty. Default false, as in VS Code. */
  readonly withSelection?: boolean;
}

/** @cold Highlights the lines of the cursors (drawn under the text, no relayout when the cursor moves). */
export function highlightActiveLine(config: ActiveLineConfig = {}): Extension {
  const color = parseColor(config.color ?? '#8080801f');
  const withSelection = config.withSelection === true;
  return renderLayer.of({
    under: true,
    /** @hot Ranges are sorted, so a line is drawn once even with several cursors on it. */
    build(view: EditorView, sink: LayerSink, first: number, last: number): void {
      const sel = view.state.selection;
      const doc = view.state.doc;
      let prev = -1;
      for (let i = 0; i < sel.count; i++) {
        if (!withSelection && !sel.isEmpty(i)) continue;
        const line = doc.lineNumberAt(sel.head(i));
        if (line === prev || line < first || line > last) continue;
        prev = line;
        sink.cells(line, 0, 0x3fffffff, color);
      }
    },
  });
}
