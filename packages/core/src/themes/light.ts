// glyphpad/themes/light (plan §16, §18): the light editor palette with a matching syntax theme.
import { type Extension, lightTheme, type Theme } from '../index.js';
import { type SyntaxTheme, syntaxTheme } from '../highlight.js';

/** Editor colors (pass to `EditorViewConfig.theme` or `view.setTheme`). */
export const theme: Theme = lightTheme;

/** Scope styles for a light background. */
export const syntax: SyntaxTheme = {
  comment: { color: '#6a737d', fontStyle: 'italic' },
  keyword: { color: '#a0279f' },
  'keyword.operator': { color: '#a0279f' },
  operator: { color: '#4b5259' },
  string: { color: '#a5470f' },
  'string.regexp': { color: '#b3261e' },
  'string.escape': { color: '#8a5a00' },
  'string.special': { color: '#8a5a00' },
  number: { color: '#17703a' },
  constant: { color: '#0b55b0' },
  literal: { color: '#0b55b0' },
  function: { color: '#6a3fc0' },
  type: { color: '#0d7680' },
  namespace: { color: '#0d7680' },
  'variable.definition': { color: '#073a7a' },
  'variable.special': { color: '#0b55b0' },
  'variable.standard': { color: '#0d7680' },
  property: { color: '#185b9e' },
  'property.definition': { color: '#185b9e' },
  tag: { color: '#17703a' },
  attribute: { color: '#6a3fc0' },
  label: { color: '#4b5259' },
  macro: { color: '#a0279f' },
  meta: { color: '#6a737d' },
  invalid: { color: '#cf222e', underline: 'squiggle' },
  'markup.heading': { color: '#0b55b0', fontWeight: 'bold' },
  'markup.bold': { fontWeight: 'bold' },
  'markup.italic': { fontStyle: 'italic' },
  'markup.link': { color: '#0b55b0', underline: 'solid' },
  'markup.code': { color: '#a5470f' },
  'markup.strike': { strikethrough: true },
  'markup.inserted': { color: '#17703a' },
  'markup.deleted': { color: '#b3261e' },
  'markup.changed': { color: '#8a5a00' },
};

/** The syntax theme as an extension. */
export const light: Extension = syntaxTheme.of(syntax);
