import { EditorState } from '@codemirror/state';
import { EditorView, lineNumbers, highlightActiveLine, drawSelection, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { bracketMatching, indentOnInput, foldGutter } from '@codemirror/language';
import { oneDark } from '@codemirror/theme-one-dark';
import { FONT_FAMILY, FONT_SIZE, LINE_HEIGHT, install } from './harness.js';

let view: EditorView;
install({
  name: 'codemirror6',
  mount(parent, doc) {
    const font = EditorView.theme({
      '&': { height: '100%', fontSize: `${FONT_SIZE}px` },
      '.cm-scroller': { fontFamily: `"${FONT_FAMILY}", monospace`, lineHeight: `${LINE_HEIGHT}px` },
    });
    // Roughly CM6's basicSetup minus autocompletion and lint, which glyphpad's basicSetup lacks too.
    const extensions = [lineNumbers(), foldGutter(), history(), drawSelection(), indentOnInput(), bracketMatching(), highlightActiveLine(), keymap.of([...defaultKeymap, ...historyKeymap]), javascript(), oneDark, font];
    view = new EditorView({ parent, state: EditorState.create({ doc, extensions }) });
  },
  scrollTop: () => view.scrollDOM.scrollTop,
  maxScrollTop: () => view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight,
  setScrollTop: (px) => {
    view.scrollDOM.scrollTop = px;
  },
  cursorAtLineEnd(line) {
    const pos = view.state.doc.line(line + 1).to;
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    view.focus();
  },
  docLength: () => view.state.doc.length,
});
