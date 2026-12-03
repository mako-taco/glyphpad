import ace from 'ace-builds';
// oxlint-disable-next-line import/no-unassigned-import -- registers the mode/theme
import 'ace-builds/src-noconflict/mode-javascript';
// oxlint-disable-next-line import/no-unassigned-import -- registers the mode/theme
import 'ace-builds/src-noconflict/theme-tomorrow_night';
import { FONT_FAMILY, FONT_SIZE, LINE_HEIGHT, install } from './harness.js';

let ed: ace.Ace.Editor;
install({
  name: 'ace',
  mount(parent, doc) {
    ed = ace.edit(parent, {
      value: doc,
      mode: 'ace/mode/javascript',
      theme: 'ace/theme/tomorrow_night',
      fontFamily: `"${FONT_FAMILY}", monospace`,
      fontSize: FONT_SIZE,
      useWorker: false, // no JSHint worker: syntax highlighting only, like the others
    });
    ed.container.style.lineHeight = `${LINE_HEIGHT}px`;
    ed.renderer.updateFontSize();
  },
  scrollTop: () => ed.session.getScrollTop(),
  maxScrollTop: () => ed.renderer.layerConfig.maxHeight - ed.renderer.scroller.clientHeight,
  setScrollTop: (px) => ed.session.setScrollTop(px),
  cursorAtLineEnd(line) {
    ed.gotoLine(line + 1, ed.session.getLine(line).length, false);
    ed.centerSelection();
    ed.focus();
  },
  docLength: () => ed.session.getValue().length,
});
