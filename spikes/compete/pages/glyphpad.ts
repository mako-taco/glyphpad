import { EditorView, EditorState, darkTheme } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';
import { lezer } from 'glyphpad/lang-lezer';
import { dark } from 'glyphpad/themes/dark';
import { parser } from '@lezer/javascript';
import { FONT_FAMILY, FONT_SIZE, LINE_HEIGHT, install } from './harness.js';

let view: EditorView;
install({
  name: 'glyphpad',
  mount(parent, doc) {
    const state = EditorState.create({ doc, extensions: [basicSetup, lezer({ parser, name: 'javascript', lineComment: '//' }), dark] });
    view = new EditorView({ parent, state, theme: darkTheme, font: { family: `"${FONT_FAMILY}", monospace`, size: FONT_SIZE, lineHeight: LINE_HEIGHT / FONT_SIZE } });
    (window as unknown as { view: EditorView }).view = view; // for profiling: view.stats
  },
  scrollTop: () => view.scrollTop,
  maxScrollTop: () => view.maxScrollTop,
  setScrollTop: (px) => view.scrollTo({ top: px }),
  cursorAtLineEnd(line) {
    const pos = view.state.doc.lineStart(line + 1) - 1;
    view.dispatch({ selection: { anchor: pos } });
    view.scrollIntoView(pos, { y: 'center' });
    view.focus();
  },
  docLength: () => view.state.doc.length,
});
