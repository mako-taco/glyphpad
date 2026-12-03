import { gutter, StateEffectType, StateField, type EditorView, type Extension } from '../../../packages/core/src/index.js';
import { hoverTooltip, tooltipBox } from '../../../packages/core/src/tooltip.js';
import { highlightWhitespace } from '../../../packages/core/src/whitespace.js';

// The plugin showcase (plan §12): small extensions written only against the public API, each
// behind a toolbar toggle.

const toggleBreakpoint = StateEffectType.define<number>({ name: 'toggleBreakpoint' });

/** Lines with a breakpoint; edits don't move them in this sketch. */
const breakpointLines = StateField.define<ReadonlySet<number>>({
  name: 'breakpoints',
  create: () => new Set(),
  update(set, tr) {
    for (const e of tr.effects) {
      if (!e.is(toggleBreakpoint)) continue;
      const next = new Set(set);
      if (next.has(e.value)) next.delete(e.value);
      else next.add(e.value);
      set = next;
    }
    return set;
  },
});

/** A breakpoint gutter: click a line's cell to toggle a red dot. */
export function breakpoints(): Extension {
  return [
    breakpointLines,
    gutter({
      id: 'breakpoints',
      width: 1,
      lineDependent: false,
      color: '#e51400',
      lineText(view, line, out) {
        if (!view.state.field(breakpointLines).has(line)) return 0;
        out[0] = 0x25cf;
        return 1;
      },
      changed: (state, prev) => state.field(breakpointLines) !== prev.field(breakpointLines),
      pointerdown(view, line) {
        view.dispatch({ effects: toggleBreakpoint.of(line) });
        return true;
      },
    }),
  ];
}

/** Trailing whitespace marked in red. */
export function trailingWhitespace(): Extension {
  return highlightWhitespace({ mode: 'trailing', color: '#e5140099' });
}

const WORD = /[\p{L}\p{N}_$]/u;

/** A hover tooltip with the word under the pointer and how often it occurs (first 1 MB). */
export function wordInfo(): Extension {
  return hoverTooltip((view: EditorView, pos: number) => {
    const doc = view.state.doc;
    const line = doc.lineNumberAt(pos);
    const start = doc.lineStart(line);
    const text = doc.sliceString(start, doc.lineEnd(line));
    let a = pos - start;
    let b = a;
    while (a > 0 && WORD.test(text[a - 1]!)) a--;
    while (b < text.length && WORD.test(text[b]!)) b++;
    if (a === b) return null;
    const word = text.slice(a, b);
    const sample = doc.sliceString(0, Math.min(doc.length, 1 << 20));
    const re = new RegExp(`(?<![\\p{L}\\p{N}_$])${word.replace(/\$/g, '\\$')}(?![\\p{L}\\p{N}_$])`, 'gu');
    const count = sample.match(re)?.length ?? 0;
    return { pos: start + a, create: () => ({ dom: tooltipBox(`${word}: ${count} occurrence${count === 1 ? '' : 's'}${doc.length > sample.length ? ' in the first MB' : ''}`) }) };
  });
}
