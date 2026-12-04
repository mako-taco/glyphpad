// Monaco with its built-in Monarch JavaScript tokenizer. Language workers are stubbed to the base
// editor worker, so no TypeScript service runs (it would add work the others don't do).
import * as monaco from 'monaco-editor/editor/editor.api.js';
// oxlint-disable-next-line import/no-unassigned-import -- registers the mode/theme
import 'monaco-editor/languages/definitions/javascript/register.js';
import { FONT_FAMILY, FONT_SIZE, LINE_HEIGHT, install } from './frame.js';

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = { getWorkerUrl: () => new URL('editor.worker.js', location.href).href };

let ed: monaco.editor.IStandaloneCodeEditor;
install({
  mount(parent, doc) {
    ed = monaco.editor.create(parent, {
      value: doc,
      language: 'javascript',
      theme: 'vs-dark',
      fontFamily: `"${FONT_FAMILY}", monospace`,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      automaticLayout: true,
      // Monaco switches highlighting off above 300k lines (the 10 MB file has 366k). Keep it on so
      // all three editors do the same work; this is the benchmark's `monaco-tuned` row.
      largeFileOptimizations: false,
      minimap: { enabled: false },
    });
  },
  maxScrollTop: () => ed.getScrollHeight() - ed.getLayoutInfo().height,
  setScrollTop: (px) => ed.setScrollTop(px),
  cursorAtLineEnd(line) {
    const model = ed.getModel() as monaco.editor.ITextModel;
    const ln = line + 1;
    ed.setPosition({ lineNumber: ln, column: model.getLineMaxColumn(ln) });
    ed.revealLineInCenter(ln);
    ed.focus();
  },
});
