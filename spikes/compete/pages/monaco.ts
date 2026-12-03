// Monaco with its built-in Monarch JavaScript tokenizer. Language workers are stubbed to the base
// editor worker, so no TypeScript service runs (it would add diagnostics work the others don't do).
import * as monaco from 'monaco-editor/editor/editor.api.js';
// oxlint-disable-next-line import/no-unassigned-import -- registers the mode/theme
import 'monaco-editor/languages/definitions/javascript/register.js';
import { FONT_FAMILY, FONT_SIZE, LINE_HEIGHT, install } from './harness.js';

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = { getWorkerUrl: () => '/editor.worker.js' };
// `?tuned` turns off largeFileOptimizations, which otherwise disables tokenizing (highlighting) for
// documents over 20 MB or 300k lines, so the 10 MB document would be plain text.
const tuned = new URLSearchParams(location.search).has('tuned');

let ed: monaco.editor.IStandaloneCodeEditor;
install({
  name: tuned ? 'monaco (tuned)' : 'monaco',
  mount(parent, doc) {
    ed = monaco.editor.create(parent, {
      value: doc,
      language: 'javascript',
      theme: 'vs-dark',
      fontFamily: `"${FONT_FAMILY}", monospace`,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      automaticLayout: false,
      largeFileOptimizations: !tuned,
    });
  },
  scrollTop: () => ed.getScrollTop(),
  maxScrollTop: () => ed.getScrollHeight() - ed.getLayoutInfo().height,
  setScrollTop: (px) => ed.setScrollTop(px),
  cursorAtLineEnd(line) {
    const model = ed.getModel() as monaco.editor.ITextModel;
    const ln = line + 1;
    ed.setPosition({ lineNumber: ln, column: model.getLineMaxColumn(ln) });
    ed.revealLineInCenter(ln);
    ed.focus();
  },
  docLength: () => (ed.getModel() as monaco.editor.ITextModel).getValueLength(),
});
