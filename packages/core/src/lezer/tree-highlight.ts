// Lezer trees to glyphpad scope names, shared by glyphpad/lang-lezer and its worker.

import { NodeProp, type Tree as LezerTree, type TreeCursor } from '@lezer/common';
import { getStyleTags, type Tag, tags as t } from '@lezer/highlight';

// --- Highlighting -------------------------------------------------------------------------------

/**
 * Lezer highlight tags to glyphpad scope names: dotted, broad to specific, close to TextMate's
 * conventions so one syntax theme serves both adapters.
 */
export const tagScopes: readonly (readonly [Tag, string])[] = [
  [t.comment, 'comment'],
  [t.lineComment, 'comment.line'],
  [t.blockComment, 'comment.block'],
  [t.docComment, 'comment.doc'],
  [t.name, 'variable'],
  [t.variableName, 'variable'],
  [t.definition(t.variableName), 'variable.definition'],
  [t.local(t.variableName), 'variable.local'],
  [t.special(t.variableName), 'variable.special'],
  [t.standard(t.variableName), 'variable.standard'],
  [t.constant(t.variableName), 'constant'],
  [t.function(t.variableName), 'function'],
  [t.function(t.definition(t.variableName)), 'function.definition'],
  [t.typeName, 'type'],
  [t.definition(t.typeName), 'type.definition'],
  [t.standard(t.typeName), 'type.standard'],
  [t.className, 'type.class'],
  [t.definition(t.className), 'type.class.definition'],
  [t.namespace, 'namespace'],
  [t.propertyName, 'property'],
  [t.definition(t.propertyName), 'property.definition'],
  [t.function(t.propertyName), 'function.method'],
  [t.function(t.definition(t.propertyName)), 'function.method.definition'],
  [t.special(t.propertyName), 'property.special'],
  [t.tagName, 'tag'],
  [t.attributeName, 'attribute'],
  [t.attributeValue, 'string.attribute'],
  [t.labelName, 'label'],
  [t.macroName, 'macro'],
  [t.literal, 'literal'],
  [t.string, 'string'],
  [t.docString, 'string.doc'],
  [t.character, 'string.char'],
  [t.special(t.string), 'string.special'],
  [t.regexp, 'string.regexp'],
  [t.escape, 'string.escape'],
  [t.url, 'string.url'],
  [t.number, 'number'],
  [t.integer, 'number.integer'],
  [t.float, 'number.float'],
  [t.unit, 'number.unit'],
  [t.bool, 'constant.bool'],
  [t.null, 'constant.null'],
  [t.atom, 'constant.atom'],
  [t.color, 'constant.color'],
  [t.keyword, 'keyword'],
  [t.self, 'keyword.self'],
  [t.modifier, 'keyword.modifier'],
  [t.operatorKeyword, 'keyword.operator.word'],
  [t.controlKeyword, 'keyword.control'],
  [t.definitionKeyword, 'keyword.definition'],
  [t.moduleKeyword, 'keyword.module'],
  [t.operator, 'operator'],
  [t.derefOperator, 'operator.deref'],
  [t.arithmeticOperator, 'operator.arithmetic'],
  [t.logicOperator, 'operator.logic'],
  [t.bitwiseOperator, 'operator.bitwise'],
  [t.compareOperator, 'operator.compare'],
  [t.updateOperator, 'operator.update'],
  [t.definitionOperator, 'operator.definition'],
  [t.typeOperator, 'operator.type'],
  [t.controlOperator, 'operator.control'],
  [t.punctuation, 'punctuation'],
  [t.separator, 'punctuation.separator'],
  [t.bracket, 'punctuation.bracket'],
  [t.angleBracket, 'punctuation.bracket.angle'],
  [t.squareBracket, 'punctuation.bracket.square'],
  [t.paren, 'punctuation.bracket.paren'],
  [t.brace, 'punctuation.bracket.brace'],
  [t.content, 'content'],
  [t.heading, 'markup.heading'],
  [t.heading1, 'markup.heading.1'],
  [t.heading2, 'markup.heading.2'],
  [t.heading3, 'markup.heading.3'],
  [t.contentSeparator, 'markup.separator'],
  [t.list, 'markup.list'],
  [t.quote, 'markup.quote'],
  [t.emphasis, 'markup.italic'],
  [t.strong, 'markup.bold'],
  [t.link, 'markup.link'],
  [t.monospace, 'markup.code'],
  [t.strikethrough, 'markup.strike'],
  [t.inserted, 'markup.inserted'],
  [t.deleted, 'markup.deleted'],
  [t.changed, 'markup.changed'],
  [t.invalid, 'invalid'],
  [t.meta, 'meta'],
  [t.documentMeta, 'meta.document'],
  [t.annotation, 'meta.annotation'],
  [t.processingInstruction, 'meta.instruction'],
];

const scopeByTag = new Map<Tag, string>(tagScopes);
// A node's tag list is a static array of its style rule, so its scope string is computed once.
const scopeByTags = new WeakMap<readonly Tag[], string | null>();

/** @cold The scope of the most specific known version of a tag (`tag.set` lists it, then its parents). */
function tagScope(tag: Tag): string | null {
  for (const s of tag.set) {
    const name = scopeByTag.get(s);
    if (name !== undefined) return name;
  }
  return null;
}

/** @cold Tags to a scope name, cached per tag array; scopes of several tags are joined with spaces. */
function tagsScope(tags: readonly Tag[]): string | null {
  let s = scopeByTags.get(tags);
  if (s !== undefined) return s;
  s = null;
  for (const tag of tags) {
    const name = tagScope(tag);
    if (name !== null) s = s === null ? name : `${s} ${name}`;
  }
  scopeByTags.set(tags, s);
  return s;
}

// Inherited scope joined with a node's own scope, cached per pair (inheriting rules are rare: markup).
const joined = new Map<string, Map<string, string>>();

/** @cold */
function join(a: string, b: string): string {
  let m = joined.get(a);
  if (m === undefined) joined.set(a, (m = new Map()));
  let s = m.get(b);
  if (s === undefined) m.set(b, (s = `${a} ${b}`));
  return s;
}

const RULE_INHERIT = 1;

/**
 * Highlights `[from, to)` of a tree into a token sink, like @lezer/highlight's `highlightTree`, but
 * entering each node at the first child that ends after `from` (Lezer skips whole balanced subtrees
 * there), so a window at the end of a huge flat document doesn't walk every top-level statement.
 * Overlay mounts (mixed languages over ranges) are highlighted as their host's children.
 */
export class TreeHighlighter {
  private _from = 0;
  private _to = 0;
  private _spanFrom = 0;
  private _spanScope = '';
  private _offset = 0;

  constructor(private readonly _put: (from: number, to: number, scope: string) => void) {}

  /** @cold Tree positions plus `offset` are document positions (a ranged parse starts its tree at the range). */
  run(tree: LezerTree, from: number, to: number, offset = 0): void {
    this._offset = offset;
    this._from = from;
    this._to = to;
    this._spanFrom = from;
    this._spanScope = '';
    this._walk(tree.cursor(), '');
    this._span(to, '');
  }

  private _span(pos: number, scope: string): void {
    if (scope === this._spanScope) return;
    if (pos > this._spanFrom && this._spanScope !== '') this._put(this._spanFrom + this._offset, pos + this._offset, this._spanScope);
    this._spanFrom = pos;
    this._spanScope = scope;
  }

  private _walk(c: TreeCursor, inherited: string): void {
    const from = this._from;
    const to = this._to;
    const start = c.from;
    if (start >= to || c.to <= from) return;
    let scope = inherited;
    const rule = getStyleTags(c);
    if (rule !== null) {
      const own = tagsScope(rule.tags);
      if (own !== null) {
        scope = scope === '' ? own : join(scope, own);
        if ((rule as unknown as { mode: number }).mode === RULE_INHERIT) inherited = scope;
      }
    }
    this._span(start > from ? start : from, scope);
    if (rule?.opaque) return;
    if (c.tree?.prop(NodeProp.mounted) !== undefined) inherited = '';
    if (!c.childAfter(from)) return;
    do {
      if (c.from >= to) break;
      this._walk(c, inherited);
      this._span(c.to < to ? c.to : to, scope);
    } while (c.nextSibling());
    c.parent();
  }
}

