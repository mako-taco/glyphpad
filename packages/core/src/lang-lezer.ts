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

import { NodeProp, type Parser, type SyntaxNode, type Tree as LezerTree, Tree } from '@lezer/common';
import { bracketPartner, DocInput, IDLE_PARSE_AHEAD, isBracket, ParseContext, SKIP_GAP, TYPING_PAUSE_MS } from './lezer/parse.js';
import type { LezerFromWorker, LezerToWorker } from './lezer/protocol.js';
import { TreeHighlighter } from './lezer/tree-highlight.js';

export { IDLE_PARSE_AHEAD, ParseContext, SKIP_GAP, TYPING_PAUSE_MS } from './lezer/parse.js';
export { tagScopes } from './lezer/tree-highlight.js';
export type { LezerFromWorker, LezerToWorker } from './lezer/protocol.js';
import {
  bracketMatcher,
  type ChangeSet,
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
  logException,
  IDLE_SLICE_MS,
  type IdleTask,
  StateField,
  ViewPlugin,
  type ViewUpdate,
} from './index.js';
import { scope, scopes, TokenWindow } from './highlight.js';

ParseContext.clock = frameClock;

/** Longest synchronous parse in a transaction, in ms. The rest happens on the idle clock. */
export const SYNC_MS = 3;
/** Characters past the viewport end that a transaction's parse covers, so typing near the bottom stays colored. */
const PARSE_AHEAD = 2048;


/** Lines around the visible ones that such a viewport parse covers. */
const SKIP_MARGIN = 20;
/** What a new state parses before any view has reported its viewport. */
const INITIAL_PARSE = 16384;

/** A Lezer language: a parser, plus a name for the `languageId` context key. */
export interface LezerConfig {
  readonly parser: Parser;
  /** The language id (`javascript`). Defaults to an LR parser's top node name, lowercased. */
  readonly name?: string;
  /** Line comment token for `toggleLineComment`, for example `//`. */
  readonly lineComment?: string;
  /** Indent new lines from the syntax tree (`lezerIndentation`). Default true. */
  readonly indent?: boolean;
  /**
   * Parses in a worker that runs `serveLezer` from glyphpad/lang-lezer-worker with the same parser.
   * Highlighting and bracket matching then come from the worker, and the state's own tree is parsed
   * only on demand (`ensureSyntaxTree`, for indentation and expand-selection).
   */
  readonly worker?: () => LezerWorkerLike;
}

/** What the plugin needs of a Worker (tests pass a fake). */
export interface LezerWorkerLike {
  postMessage(msg: LezerToWorker, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: { data: LezerFromWorker }) => void): void;
  removeEventListener(type: 'message', listener: (e: { data: LezerFromWorker }) => void): void;
  terminate(): void;
}

/** A configured language: its parse field and its highlighting plugin. */
export class LezerLanguage {
  readonly name: string;
  readonly field: StateField<ParseContext>;
  readonly extension: Extension;
  /** Parsed in a worker (`LezerConfig.worker`): the field's tree is parsed only on demand. */
  readonly inWorker: boolean;

  /** @internal */
  constructor(readonly parser: Parser, config: LezerConfig) {
    this.name = config.name ?? ((parser as { topNode?: { name: string } }).topNode?.name ?? 'text').toLowerCase();
    const worker = config.worker;
    this.inWorker = worker !== undefined;
    this.field = StateField.define<ParseContext>({
      name: `lezer:${this.name}`,
      create: (state) => {
        const cx = new ParseContext(parser, state.doc, [], Tree.empty, INITIAL_PARSE);
        if (worker === undefined) cx.work(frameClock() + SYNC_MS, cx.viewportTo);
        return cx;
      },
      update: (cx, tr) => {
        if (!tr.docChanged) return cx;
        const next = cx.changes(tr.changes, tr.state.doc);
        if (worker !== undefined) {
          mapBrackets(cx, next, tr.changes);
          return next;
        }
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
      worker !== undefined
        ? ViewPlugin.define((view) => new LezerWorkerHighlight(view, this, worker), { decorations: (p) => p.window.set })
        : ViewPlugin.define((view) => new LezerHighlight(view, this), { decorations: (p) => p.window.set }),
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

/** The view side of a Lezer language: idle parsing and the token window. */
class LezerHighlight implements IdleTask {
  readonly window: TokenWindow;
  private readonly _range = new Float64Array(2);
  private _cx: ParseContext;
  private _dead = false;
  /** The last build stopped where the tree ended, short of the window. */
  private _wasPartial = false;
  private readonly _highlighter = new TreeHighlighter((from, to, name) => this.window.add(from, to, scopes.intern(name)));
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
  const langs = state.facet(language);
  const cx = langs.length > 0 && langs[0]!.inWorker ? state.field(langs[0]!.field, false) : undefined;
  let tree: LezerTree | null;
  if (cx !== undefined) {
    // Worker mode: the pairs the worker sent for the window, else the tree only as far as it goes
    // (cursor moves don't parse on the main thread).
    const found = cx.brackets !== null ? workerBracket(state, cx, pos) : undefined;
    if (found !== undefined) return found;
    tree = cx.treeLen > pos ? cx.tree : null;
  } else {
    tree = ensureSyntaxTree(state, pos + 1, 20);
  }
  if (tree === null || tree.length === 0) return null;
  const node = tree.resolveInner(pos, 1);
  if (node.from === pos && node.to === pos + 1 && (isBracket(node, true) || isBracket(node, false))) return bracketPartner(node);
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

// --- Worker mode (`LezerConfig.worker`) ----------------------------------------------------------

const PAIRS = '(){}[]';

/**
 * @cold Worker-mode bracket lookup: the partner, -1 or -2 from the worker's pairs; undefined when
 * they don't cover `pos`. Pairs mapped through edits since are checked against the text and
 * answer only for brackets they still hold (else null: the textual scan decides).
 */
function workerBracket(state: EditorState, cx: ParseContext, pos: number): number | null | undefined {
  const b = cx.brackets!;
  if (pos < cx.bracketsFrom || pos >= cx.bracketsTo) return undefined;
  let lo = 0;
  let hi = (b.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = b[mid * 2]!;
    if (p < pos) lo = mid + 1;
    else if (p > pos) hi = mid - 1;
    else {
      const partner = b[mid * 2 + 1]!;
      if (cx.bracketsExact) return partner;
      if (partner < 0) return null;
      const doc = state.doc;
      const k = PAIRS.indexOf(String.fromCharCode(doc.charCodeAt(pos)));
      const j = PAIRS.indexOf(String.fromCharCode(doc.charCodeAt(partner)));
      return k >= 0 && j === (k ^ 1) && (k & 1) === (pos < partner ? 0 : 1) ? partner : null;
    }
  }
  // A bracket character the worker's tree has no bracket token for is in a string or comment.
  return cx.bracketsExact ? -2 : null;
}

/** @cold Carries the worker's bracket pairs to the next document version, marked inexact. */
function mapBrackets(prev: ParseContext, next: ParseContext, changes: ChangeSet): void {
  const b = prev.brackets;
  if (b === null) return;
  const out = new Int32Array(b.length);
  for (let i = 0; i < b.length; i += 2) {
    out[i] = changes.mapPos(b[i]!, 1);
    out[i + 1] = b[i + 1]! < 0 ? -1 : changes.mapPos(b[i + 1]!, 1);
  }
  next.brackets = out;
  next.bracketsFrom = changes.mapPos(prev.bracketsFrom, 1);
  next.bracketsTo = changes.mapPos(prev.bracketsTo, -1);
  next.bracketsExact = false;
}

/**
 * The view side of a Lezer language parsed in a worker: sends each transaction's changes and the
 * window around the viewport, and draws the tokens that come back. Until they arrive the window is
 * mapped through the edits, so colors don't flash.
 */
class LezerWorkerHighlight {
  readonly window: TokenWindow;
  private readonly _range = new Float64Array(2);
  private readonly _worker: LezerWorkerLike;
  /** Bumped per document-changing update; tokens of an older version are dropped. */
  private _version = 0;
  /** Worker scope ids to page scope ids. */
  private _ids = new Int32Array(64);
  private _wantFrom = -1;
  private _wantTo = -1;
  private _wantVersion = -1;
  private _last: Extract<LezerFromWorker, { type: 'tokens' }> | null = null;
  private readonly _ranges: number[] = [];
  private readonly _inserted: string[] = [];
  private _doc: EditorState['doc'] | null = null;

  constructor(
    private readonly _view: EditorView,
    private readonly _lang: LezerLanguage,
    create: () => LezerWorkerLike,
  ) {
    this.window = new TokenWindow(_view.state);
    const w = (this._worker = create());
    w.addEventListener('message', this._onMessage);
    this._post({ type: 'init', text: _view.state.doc.toString() });
    this._want(true);
  }

  update(u: ViewUpdate): void {
    let changed = false;
    for (let i = 0; i < u.transactions.length; i++) {
      const tr = u.transactions[i]!;
      if (!tr.docChanged) continue;
      this.window.map(tr.changes);
      this._sendEdit(tr.changes, tr.state.doc);
      changed = true;
    }
    if (changed) this._version++;
    if (this.window.themeChanged(u.state) && this._last !== null && this._last.version === this._version) this._build(this._last);
    if (changed || u.viewportChanged) this._want(changed);
  }

  destroy(): void {
    this._worker.removeEventListener('message', this._onMessage);
    this._worker.terminate();
  }

  private _post(msg: LezerToWorker): void {
    this._worker?.postMessage(msg);
  }

  private readonly _visit = (fromA: number, toA: number, fromB: number, toB: number): void => {
    this._ranges.push(fromA, toA, fromB, toB);
    this._inserted.push(this._doc!.sliceString(fromB, toB));
  };

  private _sendEdit(changes: ChangeSet, doc: EditorState['doc']): void {
    this._ranges.length = 0;
    this._inserted.length = 0;
    this._doc = doc;
    changes.iterChanges(this._visit);
    this._doc = null;
    this._post({ type: 'edit', version: this._version + 1, ranges: this._ranges.slice(), inserted: this._inserted.slice() });
  }

  /** Asks for the window around the viewport, unless the last request covers the visible lines at this version. */
  private _want(force: boolean): void {
    const view = this._view;
    const doc = view.state.doc;
    const vis = view.visibleLines;
    const visFrom = doc.lineStart(Math.min(vis.from, doc.lineCount - 1));
    const visTo = doc.lineEnd(Math.min(vis.to, doc.lineCount - 1));
    if (!force && this._wantVersion === this._version && visFrom >= this._wantFrom && visTo <= this._wantTo) return;
    TokenWindow.range(view, this._range);
    this._wantFrom = this._range[0]!;
    this._wantTo = this._range[1]!;
    this._wantVersion = this._version;
    this._post({ type: 'want', version: this._version, from: this._wantFrom, to: this._wantTo });
  }

  private readonly _onMessage = (e: { data: LezerFromWorker }): void => this._receive(e.data);

  private _receive(msg: LezerFromWorker): void {
    if (msg.type === 'error') {
      logException(this._view.state, new Error(`lang-lezer worker: ${msg.message}`), 'lang-lezer');
      return;
    }
    // Scope names arrive once, so they are interned even from tokens that are dropped.
    const names = msg.scopeNames;
    if (names.length > 0) {
      const need = msg.scopeFirst + names.length;
      if (need > this._ids.length) {
        const next = new Int32Array(Math.max(need, this._ids.length * 2));
        next.set(this._ids);
        this._ids = next;
      }
      for (let i = 0; i < names.length; i++) this._ids[msg.scopeFirst + i] = scope(names[i]!);
    }
    if (msg.version !== this._version) return;
    this._last = msg;
    this._build(msg);
    if (!msg.provisional) {
      const cx = this._view.state.field(this._lang.field, false);
      if (cx !== undefined) {
        cx.brackets = msg.brackets;
        cx.bracketsFrom = msg.from;
        cx.bracketsTo = msg.to;
        cx.bracketsExact = true;
      }
    }
    this._view.requestFrame();
    // The viewport may have moved past the range asked for while it was parsed.
    this._want(false);
  }

  private _build(msg: Extract<LezerFromWorker, { type: 'tokens' }>): void {
    const len = this._view.state.doc.length;
    const to = Math.min(msg.to, len);
    const w = this.window;
    w.begin(msg.from, to);
    const data = msg.data;
    const ids = this._ids;
    for (let o = 0; o + 2 < data.length; o += 3) {
      const a = data[o]!;
      if (a >= to) break;
      w.add(a, Math.min(data[o + 1]!, to), ids[data[o + 2]!]!);
    }
    w.finish();
  }
}
