// glyphpad/basic-setup (plan §8.9): the usual editor extensions in one array. Like the built-ins it
// is made of, it binds no keys; pair it with a binding layer such as @glyphpad/keys.
import { highlightActiveLine } from './active-line.js';
import { announcements } from './announce.js';
import { bracketMatching, closeBrackets } from './brackets.js';
import { foldGutter, folding } from './fold.js';
import { canvas2d } from './canvas2d.js';
import { lineNumbers } from './gutter.js';
import { indentGuides } from './indent-guides.js';
import { type Extension, history } from './index.js';
import { highlightOccurrences } from './occurrences.js';
import { search } from './search.js';
import { highlightWhitespace } from './whitespace.js';

/**
 * Line numbers, history, active line, bracket matching and auto-close, occurrence highlighting,
 * indent guides, whitespace in selections, search and replace, screen-reader announcements, the
 * Canvas2D fallback renderer, and folding with its gutter.
 */
export const basicSetup: Extension = [
  lineNumbers(),
  foldGutter(),
  folding(),
  history(),
  highlightActiveLine(),
  bracketMatching(),
  closeBrackets(),
  highlightOccurrences(),
  indentGuides(),
  highlightWhitespace({ mode: 'selection' }),
  search(),
  announcements,
  canvas2d(),
];

/** Line numbers, history and search only. */
export const minimalSetup: Extension = [lineNumbers(), history(), search()];
