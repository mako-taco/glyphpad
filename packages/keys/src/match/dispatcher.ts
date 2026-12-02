// keys/src/match/** is a hot directory: mem/no-hot-alloc applies to every function here.
import { FLAGS, hashEdge, type Keymap, type ResolvedBinding } from '../keymap.js';
import { KEY_ESCAPE, ownModifier, sequenceString } from '../names.js';
import { eventKeystroke, physicalKeystroke, type KeyEventLike } from './encode.js';
import { evalWhen, type ContextSource } from './vm.js';

/** Borrowed per-match data (valid during `run` only). */
export interface MatchInfo {
  readonly binding: ResolvedBinding;
  /** The keystroke that completed the sequence. */
  readonly keystroke: number;
}

/** Borrowed pending-sequence state, for a status-bar hint. `length` 0 means the sequence ended. */
export interface PendingChord {
  readonly length: number;
  keystroke(i: number): number;
  /** Builds the display string (`ctrl+k`); allocates, call it only to show it. */
  format(): string;
}

/** Runs a matched command. Return false to fall through to the next candidate. */
export type RunCommand = (command: string, args: unknown, event: KeyEventLike, match: Readonly<MatchInfo>) => boolean | void;

export interface DispatchOptions {
  readonly context?: ContextSource;
  readonly run: RunCommand;
  readonly onPending?: (pending: Readonly<PendingChord>) => void;
  /** A key that doesn't continue a pending chord: swallowed (default) or replayed from the start. */
  readonly onUnmatched?: 'swallow' | 'replay';
  /** Milliseconds a chord waits for its next key; 0 waits indefinitely (default). */
  readonly chordTimeout?: number;
  /** When both `g` and `g g` apply, `g` runs after this many milliseconds (default 1000). */
  readonly ambiguityTimeout?: number;
  /** Maximum keydown-to-keyup time of a modifier tap (`shift shift`). Default 300. */
  readonly tapWindow?: number;
}

class Pending implements PendingChord {
  length = 0;
  readonly keys = new Int32Array(16);
  constructor(private readonly _km: Keymap) {}
  keystroke(i: number): number {
    return this.keys[i]!;
  }
  /** @cold */
  format(): string {
    return sequenceString(Array.from(this.keys.subarray(0, this.length)), this._km.platform);
  }
}

class Match implements MatchInfo {
  binding: ResolvedBinding = null as unknown as ResolvedBinding;
  keystroke = 0;
}

function prevent(e: KeyEventLike): void {
  e.preventDefault?.();
  e.stopPropagation?.();
}

/** Matches keystrokes against a keymap: one per scope. Allocation-free per keystroke. */
export class Dispatcher {
  readonly pending: Pending;
  private _state = 0;
  private _amb = -1;
  private _ambEvent: KeyEventLike | null = null;
  private _timer: ReturnType<typeof setTimeout> | undefined = undefined;
  private _tapKs = 0;
  private _tapTime = 0;
  private readonly _match = new Match();
  private readonly _ctx: ContextSource | null;
  private readonly _onTimer = (): void => this._timeout();

  constructor(
    readonly keymap: Keymap,
    readonly options: DispatchOptions,
  ) {
    this.pending = new Pending(keymap);
    this._ctx = options.context ?? null;
  }

  /** Handles a keydown; true when it was consumed (matched or part of a pending sequence). */
  keydown(e: KeyEventLike): boolean {
    if (e.isComposing === true || e.keyCode === 229) return false;
    const km = this.keymap;
    km._ensure();
    const ks = eventKeystroke(e, km._codeMode);
    if (ks === 0) return false;
    if (ownModifier(ks & 0xffff) !== 0) {
      this._tapKs = ks;
      this._tapTime = e.timeStamp ?? 0;
      return false;
    }
    this._tapKs = 0;
    return this._press(e, ks, km._hasPhysical ? physicalKeystroke(e) : 0);
  }

  /** Handles a keyup: a modifier released quickly with no other key in between is a tap. */
  keyup(e: KeyEventLike): boolean {
    const ks = this._tapKs;
    this._tapKs = 0;
    if (ks === 0 || (eventKeystroke(e, this.keymap._codeMode) & 0xffff) !== (ks & 0xffff)) return false;
    if ((e.timeStamp ?? 0) - this._tapTime > (this.options.tapWindow ?? 300)) return false;
    return this._press(e, ks, 0);
  }

  /** Cancels a pending sequence (focus loss, Escape). */
  reset(): void {
    if (this._timer !== undefined) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
    this._state = 0;
    this._amb = -1;
    this._ambEvent = null;
    if (this.pending.length > 0) {
      this.pending.length = 0;
      this.options.onPending?.(this.pending);
    }
  }

  private _next(state: number, ks: number): number {
    const km = this.keymap;
    const t = km._table;
    const mask = km._mask;
    let h = hashEdge(state, ks) & mask;
    for (;;) {
      const s = t[h * 3]!;
      if (s === -1) return -1;
      if (s === state && t[h * 3 + 1] === ks) return t[h * 3 + 2]!;
      h = (h + 1) & mask;
    }
  }

  private _ok(e: KeyEventLike, i: number): boolean {
    const km = this.keymap;
    if (e.repeat === true && (km._flags[i]! & FLAGS.NO_REPEAT) !== 0) return false;
    return evalWhen(km._when, km._whenAt[i * 2]!, km._whenAt[i * 2 + 1]!, this._ctx);
  }

  /** Whether a binding longer than `depth` keys continues from `state` and applies now. */
  private _continues(e: KeyEventLike, state: number, depth: number): boolean {
    const km = this.keymap;
    for (let k = km._subAt[state]!, end = km._subAt[state + 1]!; k < end; k++) {
      const i = km._sub[k]!;
      if (km._bound[i]!.sequence.length > depth && this._ok(e, i)) return true;
    }
    return false;
  }

  private _hasCandidate(e: KeyEventLike, state: number): boolean {
    const km = this.keymap;
    for (let k = km._candAt[state]!, end = km._candAt[state + 1]!; k < end; k++) if (this._ok(e, km._cand[k]!)) return true;
    return false;
  }

  private _press(e: KeyEventLike, ks: number, phys: number): boolean {
    let next = this._next(this._state, ks);
    if (next < 0 && phys !== 0) next = this._next(this._state, phys);
    const depth = this.pending.length + 1;
    if (next >= 0 && this._continues(e, next, depth)) {
      this._enter(e, next, ks);
      return true;
    }
    if (next < 0 || !this._hasCandidate(e, next)) return this._unmatched(e, ks, phys);
    this.reset();
    return this._fire(e, next);
  }

  private _enter(e: KeyEventLike, next: number, ks: number): void {
    const p = this.pending;
    this._state = next;
    if (p.length < p.keys.length) p.keys[p.length++] = ks;
    if (this._timer !== undefined) clearTimeout(this._timer);
    this._timer = undefined;
    if (this._hasCandidate(e, next)) {
      this._amb = next;
      this._ambEvent = e;
      this._arm(this.options.ambiguityTimeout ?? 1000);
    } else {
      this._amb = -1;
      const t = this.options.chordTimeout ?? 0;
      if (t > 0) this._arm(t);
    }
    this.options.onPending?.(p);
    prevent(e);
  }

  private _unmatched(e: KeyEventLike, ks: number, phys: number): boolean {
    if (this._state === 0) return false;
    const amb = this._amb;
    const ambEvent = this._ambEvent;
    this.reset();
    const escape = (ks & 0xffff) === KEY_ESCAPE;
    if (!escape && amb >= 0 && ambEvent !== null) {
      this._fire(ambEvent, amb);
      return this._press(e, ks, phys);
    }
    if (!escape && this.options.onUnmatched === 'replay') return this._press(e, ks, phys);
    prevent(e);
    return true;
  }

  private _fire(e: KeyEventLike, state: number): boolean {
    const km = this.keymap;
    const run = this.options.run;
    const m = this._match;
    for (let k = km._candAt[state]!, end = km._candAt[state + 1]!; k < end; k++) {
      const i = km._cand[k]!;
      if (!this._ok(e, i)) continue;
      const b = km._bound[i]!;
      m.binding = b;
      m.keystroke = b.sequence[b.sequence.length - 1]!;
      if (run(b.command, b.args, e, m) !== false) {
        if ((km._flags[i]! & FLAGS.NO_PREVENT) === 0) prevent(e);
        return true;
      }
    }
    return false;
  }

  /** @cold */
  private _arm(ms: number): void {
    this._timer = setTimeout(this._onTimer, ms);
  }

  /** @cold */
  private _timeout(): void {
    this._timer = undefined;
    const amb = this._amb;
    const e = this._ambEvent;
    this.reset();
    if (amb >= 0 && e !== null) this._fire(e, amb);
  }
}
