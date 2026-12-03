// glyphpad/lang-lezer (plan §16): Lezer parsers as glyphpad languages.
//
// - The syntax tree lives in a state field, so headless code reads it with `syntaxTree(state)`.
//   Each edit maps the previous tree's fragments through the changes and reparses incrementally
//   (TreeFragment reuse) in the transaction, for at most SYNC_MS and only up to the end of the
//   last known viewport.
// - A view plugin finishes the parse on the idle clock in slices of at most IDLE_SLICE_MS (§3.1),
//   and turns the tree into style-id tokens for a window around the viewport (glyphpad/highlight).
//   Until the tree covers the window, the old tokens are mapped through the edits, so colors don't
//   flash while a reparse is in flight.

import { type Input, NodeProp, type Parser, type PartialParse, type SyntaxNode, type Tree as LezerTree, Tree, type TreeCursor, TreeFragment } from '@lezer/common';
import { getStyleTags, type Tag, tags as t } from '@lezer/highlight';
import {
  type ChangeSet,
  bracketMatcher,
  type CommandInfo,
  commands,
  commentTokens,
  EditorState,
  indentService,
  SelectionBuilder,
  type SelectionSet,
  StateEffectType,
  type StateCommand,
  type EditorView,
  type Extension,
  Facet,
  frameClock,
  IDLE_SLICE_MS,
  type IdleTask,
  StateField,
  type TextBuffer,
  ViewPlugin,
  type ViewUpdate,
} from './index.js';
import { scopes, TokenWindow } from './highlight.js';

/** Longest synchronous parse in a transaction, in ms. The rest happens on the idle clock. */
export const SYNC_MS = 3;
/** Characters past the viewport end that a transaction's parse covers, so typing near the bottom stays colored. */
const PARSE_AHEAD = 2048;
/**
 * How far past the viewport the idle clock parses. Beyond it a huge document isn't reparsed after
 * an edit (each reparse rebuilds the top-level node lists, which costs time and garbage in
 * proportion to the parsed length); `ensureSyntaxTree` parses further on demand.
 */
export const IDLE_PARSE_AHEAD = 262_144;
/**
 * While edits keep coming, the idle clock parses only as far as the highlighted window; the parse
 * ahead of it waits until no edit has arrived for this many ms. Otherwise every keystroke reparses
 * IDLE_PARSE_AHEAD characters that the next keystroke throws away.
 */
export const TYPING_PAUSE_MS = 300;
/**
 * When the viewport starts this far past the parsed part, the view parses the visible lines on
 * their own (as top-level code) to color them now, until the main parse catches up.
 */
export const SKIP_GAP = 65_536;
/** Lines around the visible ones that such a viewport parse covers. */
const SKIP_MARGIN = 20;
/** What a new state parses before any view has reported its viewport. */
const INITIAL_PARSE = 16384;

/** A Lezer `Input` over the piece tree: chunks of at most CHUNK characters, sliced on demand. */
class DocInput implements Input {
  readonly lineChunks = false;
  constructor(private readonly _doc: TextBuffer) {}
  get length(): number {
    return this._doc.length;
  }
  chunk(from: number): string {
    return this._doc.sliceString(from, Math.min(this._doc.length, from + 4096));
  }
  read(from: number, to: number): string {
    return this._doc.sliceString(from, to);
  }
}

/** @cold A change set as the changed ranges TreeFragment.applyChanges takes. */
function changedRanges(changes: ChangeSet): { fromA: number; toA: number; fromB: number; toB: number }[] {
  const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
  changes.iterChanges((fromA, toA, fromB, toB) => {
    ranges.push({ fromA, toA, fromB, toB });
  });
  return ranges;
}

/**
 * The parse of one document version: the tree so far, the fragments the next parse reuses, and the
 * parse in flight. The idle clock advances it in place; that only makes the tree of the same
 * document more complete, so states that share it stay consistent.
 */
export class ParseContext {
  /** The tree is valid for `[0, treeLen)`. */
  treeLen = 0;
  /** Where the transaction parse stops: the end of the last known viewport plus PARSE_AHEAD. */
  viewportTo: number;
  private _parse: PartialParse | null = null;

  /** @internal */
  constructor(
    readonly parser: Parser,
    readonly doc: TextBuffer,
    private _fragments: readonly TreeFragment[],
    public tree: LezerTree,
    viewportTo: number,
  ) {
    this.viewportTo = viewportTo;
  }

  /** The tree covers the whole document. */
  get done(): boolean {
    return this.treeLen >= this.doc.length && this._parse === null;
  }

  /**
   * @cold Parses until the tree covers `upto` or the clock passes `until` (ms). True when covered.
   */
  work(until: number, upto: number): boolean {
    const len = this.doc.length;
    if (upto > len) upto = len;
    if (this.treeLen >= upto) return true;
    for (;;) {
      if (this._parse === null) this._parse = this.parser.startParse(new DocInput(this.doc), this._fragments);
      const p = this._parse;
      if (upto < len && (p.stoppedAt === null || p.stoppedAt > upto)) p.stopAt(upto);
      for (;;) {
        const tree = p.advance();
        if (tree !== null) {
          const partial = p.stoppedAt !== null && p.stoppedAt < len;
          this._fragments = TreeFragment.addTree(tree, this._fragments, partial);
          this.treeLen = partial ? p.stoppedAt! : len;
          this.tree = tree;
          this._parse = null;
          if (this.treeLen < upto) break;
          return true;
        }
        if (frameClock() >= until) {
          this._takeTree();
          return this.treeLen >= upto;
        }
      }
    }
  }

  /**
   * @cold Out of time: stops the parse where it got to and keeps that tree, so the work survives
   * the next edit (a parse in flight can't continue across a change, but its fragments can).
   */
  private _takeTree(): void {
    const p = this._parse;
    if (p === null || p.parsedPos <= this.treeLen) return;
    if (p.stoppedAt === null || p.stoppedAt > p.parsedPos) p.stopAt(p.parsedPos);
    let tree: LezerTree | null = null;
    while (tree === null) tree = p.advance();
    this._fragments = TreeFragment.addTree(tree, this._fragments, true);
    this.treeLen = p.stoppedAt!;
    this.tree = tree;
    this._parse = null;
  }

  /** @cold The context for the document after `changes`: fragments mapped, nothing parsed yet. */
  changes(changes: ChangeSet, doc: TextBuffer): ParseContext {
    const fragments = TreeFragment.applyChanges(this._fragments, changedRanges(changes));
    return new ParseContext(this.parser, doc, fragments, Tree.empty, changes.mapPos(Math.min(this.viewportTo, changes.length), 1));
  }
}

/** A Lezer language: a parser, plus a name for the `languageId` context key. */
export interface LezerConfig {
  readonly parser: Parser;
  /** The language id (`javascript`). Defaults to an LR parser's top node name, lowercased. */
  readonly name?: string;
  /** Line comment token for `toggleLineComment`, for example `//`. */
  readonly lineComment?: string;
  /** Indent new lines from the syntax tree (`lezerIndentation`). Default true. */
  readonly indent?: boolean;
}

/** A configured language: its parse field and its highlighting plugin. */
export class LezerLanguage {
  readonly name: string;
  readonly field: StateField<ParseContext>;
  readonly extension: Extension;

  /** @internal */
  constructor(readonly parser: Parser, config: LezerConfig) {
    this.name = config.name ?? ((parser as { topNode?: { name: string } }).topNode?.name ?? 'text').toLowerCase();
    this.field = StateField.define<ParseContext>({
      name: `lezer:${this.name}`,
      create: (state) => {
        const cx = new ParseContext(parser, state.doc, [], Tree.empty, INITIAL_PARSE);
        cx.work(frameClock() + SYNC_MS, cx.viewportTo);
        return cx;
      },
      update: (cx, tr) => {
        if (!tr.docChanged) return cx;
        const next = cx.changes(tr.changes, tr.state.doc);
        // A viewport far past the parsed part is colored by the view's own viewport parse; here only
        // the part parsed before is reparsed (cheap: it reuses the fragments).
        const reach = tr.changes.mapPos(cx.treeLen, -1);
        next.work(frameClock() + SYNC_MS, next.viewportTo - reach > SKIP_GAP ? reach : next.viewportTo);
        return next;
      },
    });
    this.extension = [
      language.of(this),
      this.field,
      config.lineComment !== undefined ? commentTokens.of({ line: config.lineComment }) : [],
      config.indent === false ? [] : indentService.of(lezerIndentation),
      bracketMatcher.of(lezerBracketMatch),
      syntaxCommands,
      ViewPlugin.define((view) => new LezerHighlight(view, this), { decorations: (p) => p.window.set }),
    ];
  }
}

/** The document's language (the first, by precedence). */
export const language = Facet.define<LezerLanguage>({ name: 'language' });

/** @cold A Lezer parser as the document's language, highlighted with the active `syntaxTheme`. */
export function lezer(config: LezerConfig): Extension {
  return new LezerLanguage(config.parser, config).extension;
}

/** The syntax tree of the state, as far as it is parsed (empty without a Lezer language). */
export function syntaxTree(state: EditorState): LezerTree {
  const langs = state.facet(language);
  if (langs.length === 0) return Tree.empty;
  return state.field(langs[0]!.field, false)?.tree ?? Tree.empty;
}

/**
 * @cold The tree, parsed at least up to `upto` unless that takes longer than `timeout` ms; null
 * when the time ran out (for commands that need the tree, such as `expandSelection`).
 */
export function ensureSyntaxTree(state: EditorState, upto: number, timeout = 50): LezerTree | null {
  const langs = state.facet(language);
  if (langs.length === 0) return null;
  const cx = state.field(langs[0]!.field, false);
  if (cx === undefined) return null;
  return cx.work(frameClock() + timeout, upto) ? cx.tree : null;
}

/** The innermost node at `pos` (`side` -1 ends before it, 1 starts after it), or null without a tree. */
export function syntaxNodeAt(state: EditorState, pos: number, side: -1 | 0 | 1 = 0): SyntaxNode | null {
  const tree = syntaxTree(state);
  return tree.length === 0 ? null : tree.resolveInner(pos, side);
}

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
class TreeHighlighter {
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

/** The view side of a Lezer language: idle parsing and the token window. */
class LezerHighlight implements IdleTask {
  readonly window: TokenWindow;
  private readonly _range = new Float64Array(2);
  private _cx: ParseContext;
  private _dead = false;
  /** The last build stopped where the tree ended, short of the window. */
  private _wasPartial = false;
  private readonly _highlighter = new TreeHighlighter((from, to, scope) => this.window.add(from, to, scopes.intern(scope)));
  /** Host time of the last document change, and the timer that resumes the parse ahead after it. */
  private _lastEdit = -Infinity;
  private _pauseTimer = 0;
  private readonly _resume = (): void => {
    this._pauseTimer = 0;
    if (!this._dead && this._wantsIdle()) this._view.scheduler.requestIdle(this);
  };

  constructor(
    private readonly _view: EditorView,
    private readonly _lang: LezerLanguage,
  ) {
    this.window = new TokenWindow(_view.state);
    this._cx = _view.state.field(_lang.field);
    this._noteViewport();
    this._cx.work(frameClock() + SYNC_MS, this._cx.viewportTo);
    if (this._covers() || !this._skipBuild()) this._build();
    if (this._wantsIdle()) _view.scheduler.requestIdle(this);
  }

  update(u: ViewUpdate): void {
    const cx = u.state.field(this._lang.field, false);
    if (cx === undefined) return;
    if (u.docChanged) {
      for (let i = 0; i < u.transactions.length; i++) this.window.map(u.transactions[i]!.changes);
      this._lastEdit = this._view.scheduler.host.now();
    }
    const themed = this.window.themeChanged(u.state);
    this._cx = cx;
    this._noteViewport();
    if (themed || u.docChanged || this.window.stale || (u.viewportChanged && this.window.needs(u.view))) {
      if (this._covers()) this._build();
      else if (!this._skipBuild()) this._view.scheduler.requestIdle(this);
    }
    if (this._wantsIdle()) this._view.scheduler.requestIdle(this);
  }

  destroy(): void {
    this._dead = true;
    if (this._pauseTimer !== 0) this._view.scheduler.host.clearTimer(this._pauseTimer);
    this._pauseTimer = 0;
  }

  /** Idle clock: advances the parse; rebuilds the window once the tree covers it. */
  _idle(deadline: number): boolean {
    if (this._dead) return false;
    const cx = this._cx;
    const until = Math.min(deadline, frameClock() + IDLE_SLICE_MS);
    TokenWindow.range(this._view, this._range);
    // The window first, then up to IDLE_PARSE_AHEAD past it.
    const ahead = this._range[1]! + IDLE_PARSE_AHEAD;
    // Once the window is covered, the parse ahead of it waits for a pause in typing.
    let deferAhead = false;
    if (cx.treeLen >= this._range[1]!) {
      const host = this._view.scheduler.host;
      const quiet = host.now() - this._lastEdit;
      if (quiet < TYPING_PAUSE_MS) {
        deferAhead = true;
        if (this._pauseTimer === 0) this._pauseTimer = host.setTimer(this._resume, Math.ceil(TYPING_PAUSE_MS - quiet));
      }
    }
    const upto = cx.treeLen < this._range[1]! || deferAhead ? this._range[1]! : ahead;
    const covered = cx.work(until, upto);
    if (this.window.stale || this.window.needs(this._view) || this._wasPartial) {
      if (this._covers()) {
        this._build();
        this._view.requestFrame();
      } else if (this.window.needs(this._view) && this._skipBuild()) {
        this._view.requestFrame();
      }
    }
    if (deferAhead) return false;
    return !covered || upto < ahead;
  }

  /** The parse hasn't reached IDLE_PARSE_AHEAD past the window yet. */
  private _wantsIdle(): boolean {
    const cx = this._cx;
    if (cx.done) return false;
    TokenWindow.range(this._view, this._range);
    return cx.treeLen < Math.min(cx.doc.length, this._range[1]! + IDLE_PARSE_AHEAD);
  }

  /** The tree reaches the end of the window the next build would cover. */
  private _covers(): boolean {
    TokenWindow.range(this._view, this._range);
    return this._cx.treeLen >= this._range[1]! || this._cx.done;
  }

  /** Records the viewport end on the parse context, so the next transaction parses that far. */
  private _noteViewport(): void {
    const doc = this._view.state.doc;
    const end = doc.lineEnd(Math.min(doc.lineCount - 1, this._view.visibleLines.to));
    this._cx.viewportTo = end + PARSE_AHEAD;
  }

  /**
   * @cold The viewport is far past the main parse: parses the visible lines alone and colors them
   * from that tree. False when the gap is small enough to wait for the main parse.
   */
  private _skipBuild(): boolean {
    const cx = this._cx;
    const doc = cx.doc;
    const vis = this._view.visibleLines;
    const from = doc.lineStart(Math.max(0, vis.from - SKIP_MARGIN));
    if (from - cx.treeLen < SKIP_GAP) return false;
    const to = doc.lineEnd(Math.min(doc.lineCount - 1, vis.to + SKIP_MARGIN));
    // Fresh each time: a ranged parse's tree is relative to its range, so its fragments can't be reused.
    const p = cx.parser.startParse(new DocInput(doc), [], [{ from, to }]);
    let tree: LezerTree | null = null;
    while (tree === null) tree = p.advance();
    this._wasPartial = true;
    this.window.begin(from, to);
    // A ranged parse's tree starts at the range.
    this._highlighter.run(tree, 0, to - from, from);
    this.window.finish();
    return true;
  }

  private _build(): void {
    const cx = this._cx;
    TokenWindow.range(this._view, this._range);
    const from = this._range[0]!;
    const to = Math.min(this._range[1]!, cx.done ? this._range[1]! : cx.treeLen);
    this._wasPartial = to < this._range[1]!;
    this.window.begin(from, to);
    if (to > from) this._highlighter.run(cx.tree, from, to);
    this.window.finish();
  }
}

/** Node props plugins may want with the tree (re-exported so they share this copy of @lezer/common). */
export { NodeProp, Tree };

// --- Syntax-aware commands (§16, M7): expand and shrink selection, smart indentation ------------

const selectionHistory = StateEffectType.define<SelectionSet | null>();

/** Selections that `expandSelection` grew from, so `shrinkSelection` can go back. Any other selection change clears them. */
const expandStack = StateField.define<readonly SelectionSet[]>({
  name: 'expandStack',
  create: () => [],
  update(stack, tr) {
    for (const e of tr.effects) {
      if (!e.is(selectionHistory)) continue;
      const prev = e.value;
      return prev === null ? stack.slice(0, -1) : [...stack, prev];
    }
    return tr.selectionSet || tr.docChanged ? (stack.length === 0 ? stack : []) : stack;
  },
});

/** @cold True for a node made of one bracket character. */
function isBracket(node: SyntaxNode, open: boolean): boolean {
  if (node.to - node.from !== 1) return false;
  const n = node.name;
  return open ? n === '{' || n === '(' || n === '[' : n === '}' || n === ')' || n === ']';
}

/**
 * @cold The smallest syntax range strictly larger than `[from, to)`: a node, or the inside of a
 * bracketed node (between its brackets) before the node itself.
 */
function expandRange(tree: LezerTree, from: number, to: number, out: Float64Array): boolean {
  for (let node: SyntaxNode | null = tree.resolveInner(from, 1); node !== null; node = node.parent) {
    if (node.from > from || node.to < to) {
      // resolveInner(from, 1) can pick a node starting at `from` that ends before `to`: climb on.
      continue;
    }
    const first = node.firstChild;
    const last = node.lastChild;
    if (first !== null && last !== null && first !== last && isBracket(first, true) && isBracket(last, false)) {
      const a = first.to;
      const b = last.from;
      if (a <= from && b >= to && (a < from || b > to)) {
        out[0] = a;
        out[1] = b;
        return true;
      }
    }
    if (node.from < from || node.to > to) {
      out[0] = node.from;
      out[1] = node.to;
      return true;
    }
  }
  return false;
}

const expandOut = new Float64Array(2);

/** Grows every range to the enclosing syntax node (VS Code's Expand Selection). */
export const expandSelection: StateCommand = (target) => {
  const state = target.state;
  const sel = state.selection;
  const tree = ensureSyntaxTree(state, sel.max, 200);
  if (tree === null || tree.length === 0) return false;
  const b = new SelectionBuilder();
  let grew = false;
  for (let i = 0; i < sel.count; i++) {
    const from = sel.from(i);
    const to = sel.to(i);
    if (expandRange(tree, from, to, expandOut)) {
      b.add(expandOut[0]!, expandOut[1]!);
      grew = true;
    } else {
      b.add(sel.anchor(i), sel.head(i));
    }
  }
  if (!grew) return false;
  target.dispatch(state.update({ selection: b.finish(sel.main), effects: selectionHistory.of(sel), userEvent: 'select.expand' }));
  return true;
};

/** Returns to the selection before the last `expandSelection`. */
export const shrinkSelection: StateCommand = (target) => {
  const state = target.state;
  const stack = state.field(expandStack, false);
  if (stack === undefined || stack.length === 0) return false;
  target.dispatch(state.update({ selection: stack[stack.length - 1]!, effects: selectionHistory.of(null), userEvent: 'select.shrink' }));
  return true;
};

/** @cold Indentation columns of a line (tabs expanded). */
function lineIndentCols(state: EditorState, line: number): number {
  const doc = state.doc;
  const start = doc.lineStart(line);
  const end = doc.lineEnd(line);
  const tab = state.tabSize;
  let col = 0;
  for (let p = start; p < end; p++) {
    const c = doc.charCodeAt(p);
    if (c === 32) col++;
    else if (c === 9) col += tab - (col % tab);
    else break;
  }
  return col;
}

/** @cold Width of one indent unit in columns. */
function unitCols(state: EditorState): number {
  const unit = state.facet(EditorState.indentUnit);
  return unit === '\t' ? state.tabSize : unit.length;
}

/**
 * @cold Tree-based indentation for a line starting at `pos` (the `indentService` contract): one
 * unit deeper than the line that opens the innermost enclosing bracketed node, or that line's own
 * indentation when the new line starts with the node's closing bracket. Inside strings and
 * comments, and outside any bracketed node, it defers (null).
 */
export function lezerIndentation(state: EditorState, pos: number, empty: boolean): number | null {
  const tree = ensureSyntaxTree(state, pos, 50);
  if (tree === null || tree.length === 0) return null;
  const doc = state.doc;
  const inner = tree.resolveInner(pos, -1);
  if (inner.from < pos && inner.to > pos && /String|Comment|Template/.test(inner.name)) return null;
  // Start at the last token before `pos`, so an unclosed node (an error recovery that ends at its
  // last token, before the line break) still encloses the new line.
  let p = pos;
  while (p > 0) {
    const c = doc.charCodeAt(p - 1);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    p--;
  }
  for (let node: SyntaxNode | null = tree.resolveInner(p, -1); node !== null; node = node.parent) {
    const first = node.firstChild;
    if (first === null || !isBracket(first, true) || first.to > pos) continue;
    const last = node.lastChild;
    const closed = last !== null && last !== first && isBracket(last, false);
    if (closed && last.from < pos) continue;
    const base = lineIndentCols(state, doc.lineNumberAt(first.from));
    return !empty && closed && last.from === pos ? base : base + unitCols(state);
  }
  return null;
}

/**
 * @cold Tree-based bracket matching (the `bracketMatcher` contract): a bracket token's partner is
 * the other bracket of its parent node. A bracket character inside a string or comment is no
 * bracket (-2); where the tree has no bracket token, the textual scan decides (null).
 */
export function lezerBracketMatch(state: EditorState, pos: number): number | null {
  const tree = ensureSyntaxTree(state, pos + 1, 20);
  if (tree === null || tree.length === 0) return null;
  const node = tree.resolveInner(pos, 1);
  if (node.from === pos && node.to === pos + 1 && (isBracket(node, true) || isBracket(node, false))) {
    const parent = node.parent;
    if (parent === null) return -1;
    if (isBracket(node, true)) {
      const last = parent.lastChild;
      return last !== null && last.from > pos && isBracket(last, false) ? last.from : -1;
    }
    const first = parent.firstChild;
    return first !== null && first.from < pos && isBracket(first, true) ? first.from : -1;
  }
  const inner = tree.resolveInner(pos, 1);
  return /String|Comment|Template|RegExp/.test(inner.name) ? -2 : null;
}

/** The commands every Lezer language registers. */
export const syntaxCommandInfos: readonly CommandInfo[] = [
  { id: 'editor.expandSelection', title: 'Expand Selection', category: 'selection', run: expandSelection },
  {
    id: 'editor.shrinkSelection',
    title: 'Shrink Selection',
    category: 'selection',
    run: shrinkSelection,
    isEnabled: (s) => (s.field(expandStack, false)?.length ?? 0) > 0,
  },
];

/** Registered by every Lezer language: tree-based selection commands and their history. */
const syntaxCommands: Extension = [expandStack, commands.of(syntaxCommandInfos)];
