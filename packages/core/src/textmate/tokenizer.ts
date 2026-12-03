// The worker side of glyphpad/lang-textmate (plan §16): a TextMate grammar tokenizing a document
// line by line. It keeps the rule stack at the start of each line and each line's tokens; an edit
// invalidates its lines, and retokenizing stops early once a line ends in the same state as before.
// Plain TypeScript with no DOM, so tests run it directly; the worker entry wraps it in messages.

import { type IGrammar, INITIAL, type StateStack } from 'vscode-textmate';

/** Scope stacks are sent as one string, outermost first without the root, space-separated. */
export class ScopeInterner {
  private readonly _ids = new Map<string, number>();
  /** Names interned since the last `takeNew`. */
  private _fresh: string[] = [];
  private _sent = 0;

  intern(name: string): number {
    let id = this._ids.get(name);
    if (id === undefined) {
      id = this._ids.size;
      this._ids.set(name, id);
      this._fresh.push(name);
    }
    return id;
  }

  /** Names interned since the last call, with the id of the first. */
  takeNew(): { first: number; names: string[] } {
    const out = { first: this._sent, names: this._fresh };
    this._sent += this._fresh.length;
    this._fresh = [];
    return out;
  }
}

/** Per-line tokens as (start, end, scope id) triples, in UTF-16 columns. */
export type LineTokens = Uint32Array;

const EMPTY = new Uint32Array(0);

export class LineTokenizer {
  readonly lines: string[];
  /** Rule stack at the start of each line (null: unknown). */
  private _stacks: (StateStack | null)[];
  private _tokens: (LineTokens | null)[];
  /** Lines before this one have tokens and correct start stacks. */
  private _valid = 0;
  readonly scopes = new ScopeInterner();

  constructor(
    private readonly _grammar: IGrammar,
    text: string,
    /** Scope names dropped from stacks (the grammar's root scope). */
    private readonly _root: string,
  ) {
    this.lines = text.split(/\r\n?|\n/);
    this._stacks = Array.from({ length: this.lines.length }, () => null);
    this._stacks[0] = INITIAL;
    this._tokens = Array.from({ length: this.lines.length }, () => null);
  }

  get lineCount(): number {
    return this.lines.length;
  }

  /** Lines before this one are tokenized. */
  get validTo(): number {
    return this._valid;
  }

  /** Replaces lines `[from, from + removed)` with `inserted`. */
  edit(from: number, removed: number, inserted: readonly string[]): void {
    this.lines.splice(from, removed, ...inserted);
    const stack = this._stacks[from] ?? null;
    this._stacks.splice(from, removed, ...Array.from({ length: inserted.length }, () => null));
    this._tokens.splice(from, removed, ...Array.from({ length: inserted.length }, () => null));
    // The first replaced line still starts in the state the line before it ended in.
    if (inserted.length > 0) this._stacks[from] = from === 0 ? INITIAL : stack;
    else if (from < this.lines.length) {
      // Lines were only removed: the line now at `from` must be checked against the state the line
      // before it ends in, so redo that line too.
      this._stacks[from] = from === 0 ? INITIAL : null;
      this._tokens[from] = null;
    }
    if (from < this._valid) this._valid = from;
  }

  /**
   * Tokenizes until line `upto` (exclusive) has tokens or `deadline` (ms, `performance.now`)
   * passes. True when done.
   */
  tokenizeTo(upto: number, deadline: number): boolean {
    const n = this.lines.length;
    if (upto > n) upto = n;
    let i = this._valid;
    while (i < upto) {
      if (this._tokens[i] !== null && this._stacks[i] !== null) {
        i++;
        continue;
      }
      let stack = this._stacks[i];
      if (stack === null || stack === undefined) stack = i === 0 ? INITIAL : null;
      if (stack === null) {
        // Unknown start state: the previous line must be redone first.
        i--;
        this._tokens[i] = null;
        if (i < this._valid) this._valid = i;
        continue;
      }
      const r = this._grammar.tokenizeLine(this.lines[i]!, stack, 500);
      this._tokens[i] = this._pack(r.tokens, this.lines[i]!.length);
      if (i + 1 < n) {
        const next = this._stacks[i + 1];
        if (next === null || next === undefined || !next.equals(r.ruleStack)) {
          this._stacks[i + 1] = r.ruleStack;
          this._tokens[i + 1] = null;
        }
      }
      i++;
      this._valid = i;
      if ((i & 15) === 0 && performance.now() > deadline) return i >= upto;
    }
    if (i > this._valid) this._valid = i;
    return true;
  }

  /** Tokens of a line, or null when not tokenized yet. */
  tokens(line: number): LineTokens | null {
    return line < this._valid ? (this._tokens[line] ?? null) : null;
  }

  /**
   * The scope string of a token: its stack without the root scope and without `meta.*` scopes,
   * which mark structure (a function call's arguments) rather than a kind of token, so a theme's
   * `meta` color would otherwise paint whole regions. '' for a token with no scope of its own.
   */
  private _name(stack: readonly string[]): string {
    let out = '';
    for (let i = 0; i < stack.length; i++) {
      const s = stack[i]!;
      if (s === this._root || s.startsWith('meta.')) continue;
      out = out === '' ? s : `${out} ${s}`;
    }
    return out;
  }

  /** Tokenizes lines `[from, to)` starting from the initial state, without storing anything: a guess for lines far past the tokenized ones. Packed like `packLines`. */
  detached(from: number, to: number): Uint32Array {
    const parts: LineTokens[] = [];
    let size = 0;
    let stack: StateStack = INITIAL;
    for (let l = from; l < to && l < this.lines.length; l++) {
      const r = this._grammar.tokenizeLine(this.lines[l]!, stack, 500);
      stack = r.ruleStack;
      const p = this._pack(r.tokens, this.lines[l]!.length);
      parts.push(p);
      size += 1 + p.length;
    }
    const out = new Uint32Array(size);
    let o = 0;
    for (const p of parts) {
      out[o++] = p.length / 3;
      out.set(p, o);
      o += p.length;
    }
    return out;
  }

  private _pack(tokens: readonly { startIndex: number; endIndex: number; scopes: string[] }[], lineLen: number): LineTokens {
    if (tokens.length === 0) return EMPTY;
    const out = new Uint32Array(tokens.length * 3);
    let n = 0;
    for (const t of tokens) {
      // The last token may run past the line (vscode-textmate tokenizes it with a newline).
      const end = t.endIndex > lineLen ? lineLen : t.endIndex;
      if (end <= t.startIndex) continue;
      const name = this._name(t.scopes);
      if (name === '') continue;
      const id = this.scopes.intern(name);
      if (n > 0 && out[n - 1] === id && out[n - 2] === t.startIndex) {
        out[n - 2] = end;
        continue;
      }
      out[n] = t.startIndex;
      out[n + 1] = end;
      out[n + 2] = id;
      n += 3;
    }
    return n === 0 ? EMPTY : n === out.length ? out : out.slice(0, n);
  }
}

/** Packs tokens of lines `[from, to)` for transfer: per line its triple count, then the triples. */
export function packLines(t: LineTokenizer, from: number, to: number): Uint32Array {
  let size = 0;
  for (let l = from; l < to; l++) size += 1 + (t.tokens(l)?.length ?? 0);
  const out = new Uint32Array(size);
  let o = 0;
  for (let l = from; l < to; l++) {
    const tk = t.tokens(l) ?? EMPTY;
    out[o++] = tk.length / 3;
    out.set(tk, o);
    o += tk.length;
  }
  return out;
}
