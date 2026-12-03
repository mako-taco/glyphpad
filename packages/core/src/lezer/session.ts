// The worker side of glyphpad/lang-lezer as a plain class: messages in, messages out, and a `step`
// the worker entry calls in time slices. Tests drive it directly in Node.
//
// The worker keeps a mirror of the document and one continuous incremental parse of it. Each edit
// maps the parse's fragments through the changes; a `want` is answered once the tree covers the
// wanted range. Past it, the parse runs IDLE_PARSE_AHEAD further after a pause in typing, as the
// main-thread parser does.

import { type Parser, type Tree as LezerTree, Tree } from '@lezer/common';
import { TextBuffer } from '../text/piece-tree.js';
import { bracketPartner, type ChangedRange, DocInput, IDLE_PARSE_AHEAD, isBracket, ParseContext, SKIP_GAP, TYPING_PAUSE_MS } from './parse.js';
import type { LezerFromWorker, LezerToWorker } from './protocol.js';
import { TreeHighlighter } from './tree-highlight.js';

const NONE = 0;
const GUESSED = 1;
const SENT = 2;

export class LezerSession {
  private _cx: ParseContext | null = null;
  private _version = 0;
  private _wantFrom = 0;
  private _wantTo = 0;
  private _wantVersion = -1;
  private _sent = SENT;
  private _lastEdit = -Infinity;
  private readonly _ids = new Map<string, number>();
  private _newNames: string[] = [];
  private _newFirst = 0;
  private _tokens: number[] = [];
  private _offset = 0;
  private readonly _highlighter = new TreeHighlighter((from, to, scope) => {
    let id = this._ids.get(scope);
    if (id === undefined) {
      id = this._ids.size;
      this._ids.set(scope, id);
      this._newNames.push(scope);
    }
    this._tokens.push(from + this._offset, to + this._offset, id);
  });

  constructor(
    private readonly _parser: Parser,
    private readonly _post: (msg: LezerFromWorker, transfer: Transferable[]) => void,
    /** Called when there is work for `step`, now (0) or after `delay` ms. */
    private readonly _wake: (delay: number) => void,
    private readonly _now: () => number = () => performance.now(),
  ) {}

  /** The parse, for tests. */
  get context(): ParseContext | null {
    return this._cx;
  }

  handle(msg: LezerToWorker): void {
    if (msg.type === 'init') {
      this._cx = new ParseContext(this._parser, TextBuffer.of(msg.text), [], Tree.empty, 0);
      this._version = 0;
    } else if (this._cx === null) {
      return;
    } else if (msg.type === 'edit') {
      this._edit(this._cx, msg.ranges, msg.inserted);
      this._version = msg.version;
      this._lastEdit = this._now();
    } else {
      this._wantFrom = msg.from;
      this._wantTo = Math.min(msg.to, this._cx.doc.length);
      this._wantVersion = msg.version;
      this._sent = NONE;
    }
    this._wake(0);
  }

  private _edit(cx: ParseContext, r: number[], inserted: string[]): void {
    let doc = cx.doc;
    const ranges: ChangedRange[] = [];
    for (let i = 0, k = 0; i < r.length; i += 4, k++) {
      const fromA = r[i]!;
      const toA = r[i + 1]!;
      const fromB = r[i + 2]!;
      // Earlier changes are applied already, so this one starts at its new-document position.
      doc = doc.replace(fromB, fromB + (toA - fromA), inserted[k]!);
      ranges.push({ fromA, toA, fromB, toB: r[i + 3]! });
    }
    this._cx = cx.withRanges(ranges, doc, 0);
  }

  /** Works until `deadline` (ms, `performance.now`). True while there is more to do now. */
  step(deadline: number): boolean {
    const cx = this._cx;
    if (cx === null) return false;
    if (this._sent !== SENT && this._wantVersion === this._version) {
      const from = this._wantFrom;
      const to = this._wantTo;
      if (this._sent === NONE && from - cx.treeLen > SKIP_GAP) {
        this._sendRanged(cx, from, to);
        this._sent = GUESSED;
      }
      if (!cx.work(deadline, to, true)) return true;
      this._send(cx, from, to);
      this._sent = SENT;
    }
    // Then IDLE_PARSE_AHEAD past the wanted range, once typing pauses.
    const ahead = Math.min(cx.doc.length, this._wantTo + IDLE_PARSE_AHEAD);
    if (cx.treeLen >= ahead || cx.done) return false;
    const quiet = this._now() - this._lastEdit;
    if (quiet < TYPING_PAUSE_MS) {
      this._wake(Math.ceil(TYPING_PAUSE_MS - quiet));
      return false;
    }
    return !cx.work(deadline, ahead, true);
  }

  private _send(cx: ParseContext, from: number, to: number): void {
    const tree = cx.tree;
    this._tokens.length = 0;
    this._offset = 0;
    if (to > from) this._highlighter.run(tree, from, to);
    const pairs: number[] = [];
    tree.iterate({
      from,
      to,
      enter: (n) => {
        if (n.to - n.from !== 1 || n.from < from || n.from >= to) return;
        const node = n.node;
        if (isBracket(node, true) || isBracket(node, false)) pairs.push(n.from, bracketPartner(node));
      },
    });
    this._postTokens(from, to, Int32Array.from(pairs), false);
  }

  /** @cold Parses `[from, to)` on its own, as top-level code, and sends its tokens as a guess. */
  private _sendRanged(cx: ParseContext, from: number, to: number): void {
    const doc = cx.doc;
    from = doc.lineStart(doc.lineNumberAt(from));
    const p = this._parser.startParse(new DocInput(doc), [], [{ from, to }]);
    let tree: LezerTree | null = null;
    while (tree === null) tree = p.advance();
    this._tokens.length = 0;
    // A ranged parse's tree starts at the range.
    this._offset = from;
    this._highlighter.run(tree, 0, to - from);
    this._offset = 0;
    this._postTokens(from, to, new Int32Array(0), true);
  }

  private _postTokens(from: number, to: number, brackets: Int32Array, provisional: boolean): void {
    const data = Uint32Array.from(this._tokens);
    this._tokens.length = 0;
    const scopeNames = this._newNames;
    const scopeFirst = this._newFirst;
    this._newNames = [];
    this._newFirst = this._ids.size;
    this._post(
      { type: 'tokens', version: this._version, from, to, data, scopeFirst, scopeNames, brackets, provisional },
      [data.buffer, brackets.buffer],
    );
  }
}
