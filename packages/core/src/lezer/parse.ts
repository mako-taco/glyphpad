// The Lezer parse of one document version, shared by glyphpad/lang-lezer's main-thread parse and
// its worker (lezer/session.ts). Imports no editor code beyond the piece tree, so the worker bundle
// stays small.

import { type Input, type Parser, type PartialParse, type SyntaxNode, type Tree as LezerTree, Tree, TreeFragment } from '@lezer/common';
import type { ChangeSet } from '../state/change-set.js';
import type { TextBuffer } from '../text/piece-tree.js';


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

/** A changed range as TreeFragment.applyChanges takes it. */
export interface ChangedRange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

/** A Lezer `Input` over the piece tree: chunks of at most CHUNK characters, sliced on demand. */
export class DocInput implements Input {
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
export function changedRanges(changes: ChangeSet): ChangedRange[] {
  const ranges: ChangedRange[] = [];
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
  /**
   * Bracket pairs that a worker parse found in `[bracketsFrom, bracketsTo)`, as (bracket, partner
   * or -1) sorted by bracket. Not `bracketsExact` when mapped through edits since.
   */
  brackets: Int32Array | null = null;
  bracketsFrom = 0;
  bracketsTo = 0;
  bracketsExact = false;
  /** The clock `work` deadlines are measured on (lang-lezer sets glyphpad's frame clock). */
  static clock: () => number = () => performance.now();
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
   * Out of time, the parse so far becomes the tree, unless `keepInFlight` (then it continues on
   * the next call, which saves finishing a tree per slice; an edit still keeps its work).
   */
  work(until: number, upto: number, keepInFlight = false): boolean {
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
        if (ParseContext.clock() >= until) {
          if (keepInFlight) return false;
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
    return this.withRanges(changedRanges(changes), doc, changes.mapPos(Math.min(this.viewportTo, changes.length), 1));
  }

  /**
   * @cold Like `changes`, from changed ranges. Work in flight is kept first (its fragments survive),
   * so a caller that parses in slices loses nothing to an edit.
   */
  withRanges(ranges: readonly ChangedRange[], doc: TextBuffer, viewportTo: number): ParseContext {
    this._takeTree();
    const fragments = TreeFragment.applyChanges(this._fragments, ranges);
    return new ParseContext(this.parser, doc, fragments, Tree.empty, viewportTo);
  }
}


/** @cold True for a node made of one bracket character (`open` picks opening or closing ones). */
export function isBracket(node: SyntaxNode, open: boolean): boolean {
  if (node.to - node.from !== 1) return false;
  const n = node.name;
  return open ? n === '{' || n === '(' || n === '[' : n === '}' || n === ')' || n === ']';
}

/** @cold The position of a bracket token's partner (the other bracket of its parent), or -1. */
export function bracketPartner(node: SyntaxNode): number {
  const parent = node.parent;
  if (parent === null) return -1;
  if (isBracket(node, true)) {
    const last = parent.lastChild;
    return last !== null && last.from > node.from && isBracket(last, false) ? last.from : -1;
  }
  const first = parent.firstChild;
  return first !== null && first.from < node.from && isBracket(first, true) ? first.from : -1;
}
