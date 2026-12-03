// glyphpad/themes/dark (plan §16, §18): the dark editor palette with a matching syntax theme.
import { darkTheme, type Extension, type Theme } from '../index.js';
import { type SyntaxTheme, syntaxTheme } from '../highlight.js';

/** Editor colors (pass to `EditorViewConfig.theme` or `view.setTheme`). */
export const theme: Theme = darkTheme;

/** Scope styles for a dark background. */
export const syntax: SyntaxTheme = {
  comment: { color: '#7c8a7e', fontStyle: 'italic' },
  keyword: { color: '#cf8ee0' },
  'keyword.operator': { color: '#cf8ee0' },
  operator: { color: '#c6c9ce' },
  string: { color: '#d7a46f' },
  'string.regexp': { color: '#e48a7c' },
  'string.escape': { color: '#e6c07b' },
  'string.special': { color: '#e6c07b' },
  number: { color: '#a8d38f' },
  constant: { color: '#79b8f0' },
  literal: { color: '#79b8f0' },
  function: { color: '#e8dc8f' },
  type: { color: '#5ccfbe' },
  namespace: { color: '#5ccfbe' },
  'variable.definition': { color: '#9fd3fb' },
  'variable.special': { color: '#79b8f0' },
  'variable.standard': { color: '#5ccfbe' },
  property: { color: '#a6c5ea' },
  'property.definition': { color: '#a6c5ea' },
  tag: { color: '#79b8f0' },
  attribute: { color: '#9fd3fb' },
  label: { color: '#c6c9ce' },
  macro: { color: '#cf8ee0' },
  meta: { color: '#9aa0a6' },
  invalid: { color: '#f14c4c', underline: 'squiggle' },
  'markup.heading': { color: '#79b8f0', fontWeight: 'bold' },
  'markup.bold': { fontWeight: 'bold' },
  'markup.italic': { fontStyle: 'italic' },
  'markup.link': { color: '#79b8f0', underline: 'solid' },
  'markup.code': { color: '#d7a46f' },
  'markup.strike': { strikethrough: true },
  'markup.inserted': { color: '#a8d38f' },
  'markup.deleted': { color: '#f28b82' },
  'markup.changed': { color: '#e6c07b' },
};

/** The syntax theme as an extension. */
export const dark: Extension = syntaxTheme.of(syntax);
