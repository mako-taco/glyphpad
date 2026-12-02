import { record } from './attach.js';
import { eventKeystroke, type KeyEventLike } from './match/encode.js';
import { evalWhen, WhenProgram, type ContextSource } from './match/vm.js';
import { detectPlatform, parseSequence, sequenceString, type Platform } from './names.js';
import { compileWhen } from './when.js';

export type KeySpec = string | { readonly mac?: string; readonly win?: string; readonly linux?: string; readonly default?: string };

/** One binding, as plain data compatible with VS Code `keybindings.json`. */
export interface Binding {
  readonly key: KeySpec;
  /** Command id; `-id` removes earlier bindings of `id` (with the same key and when-clause, when given). */
  readonly command: string;
  readonly when?: string;
  readonly args?: unknown;
  /** Higher wins among bindings of the same keystroke. Default 0. */
  readonly priority?: number;
  /** Layer name for `createKeymap({ bindings })`; `add` takes the layer as an argument. */
  readonly layer?: string;
  /** Run on auto-repeat. Default true. */
  readonly repeat?: boolean;
  /** Call `preventDefault` and `stopPropagation` on a match. Default true. */
  readonly preventDefault?: boolean;
}

export interface KeymapOptions {
  /** Precedence order; later layers win. Default `['default', 'extension', 'user']`. */
  readonly layers?: readonly string[];
  readonly bindings?: readonly Binding[];
  readonly platform?: Platform;
  /** `'code'` makes every character binding physical (VS Code `keyboard.dispatch`). Default `'key'`. */
  readonly dispatch?: 'key' | 'code';
}

/** A binding as compiled for this platform. */
export interface ResolvedBinding {
  readonly binding: Readonly<Binding>;
  readonly command: string;
  readonly args: unknown;
  /** Canonical sequence (`ctrl+k ctrl+c`, `cmd+d`). */
  readonly key: string;
  readonly when: string;
  readonly layer: string;
  readonly sequence: readonly number[];
}

export interface Conflict {
  /** `'duplicate'`: same keys, overlapping when-clauses. `'prefix'`: a binding hides a longer sequence. */
  readonly kind: 'duplicate' | 'prefix';
  readonly key: string;
  readonly bindings: readonly ResolvedBinding[];
}

export interface Explanation {
  readonly binding: ResolvedBinding;
  readonly result: 'match' | 'when' | 'repeat' | 'prefix';
}

interface Entry {
  readonly binding: Binding;
  readonly layer: string;
  readonly order: number;
  readonly handle: number;
}

const FLAG_NO_REPEAT = 1;
const FLAG_NO_PREVENT = 2;

function freeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) freeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

function reversed<T>(a: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = a.length - 1; i >= 0; i--) out.push(a[i]!);
  return out;
}

function platformKey(key: KeySpec, platform: Platform): string | undefined {
  return typeof key === 'string' ? key : (key[platform] ?? key.default);
}

export class Keymap {
  readonly platform: Platform;
  readonly layers: readonly string[];
  /** @internal */ readonly _codeMode: boolean;
  private readonly _entries: Entry[] = [];
  private _order = 0;
  private _version = 0;
  private _compiled = -1;
  private readonly _lookup = new Map<string, readonly ResolvedBinding[]>();
  private readonly _listeners: (() => void)[] = [];

  // Compiled form: an open-addressed (state, keystroke) → next-state table, and per state a
  // precedence-sorted candidate list and the bindings below it.
  /** @internal */ _bound: ResolvedBinding[] = [];
  /** @internal */ _flags = new Uint8Array(0);
  /** @internal */ _whenAt = new Int32Array(0);
  /** @internal */ readonly _when = new WhenProgram();
  /** @internal */ _table = new Int32Array(3).fill(-1);
  /** @internal */ _mask = 0;
  /** @internal */ _candAt = new Int32Array(2);
  /** @internal */ _cand = new Int32Array(0);
  /** @internal */ _subAt = new Int32Array(2);
  /** @internal */ _sub = new Int32Array(0);
  /** @internal */ _hasPhysical = false;

  constructor(options: KeymapOptions = {}) {
    this.platform = options.platform ?? detectPlatform();
    this.layers = options.layers ?? ['default', 'extension', 'user'];
    this._codeMode = options.dispatch === 'code';
    if (options.bindings) {
      for (const b of options.bindings) this._push(b, b.layer ?? this.layers[0]!, 0);
    }
  }

  /** Adds bindings to a layer (default: the first). Returns a handle for `remove`. */
  add(bindings: readonly Binding[], layer: string = this.layers[0]!): number {
    const handle = ++this._order;
    for (const b of bindings) this._push(b, layer, handle);
    this._changed();
    return handle;
  }

  remove(handle: number): void {
    const before = this._entries.length;
    for (let i = this._entries.length - 1; i >= 0; i--) if (this._entries[i]!.handle === handle) this._entries.splice(i, 1);
    if (this._entries.length !== before) this._changed();
  }

  /** Replaces every binding in a layer. */
  setLayer(layer: string, bindings: readonly Binding[]): void {
    for (let i = this._entries.length - 1; i >= 0; i--) if (this._entries[i]!.layer === layer) this._entries.splice(i, 1);
    for (const b of bindings) this._push(b, layer, 0);
    this._changed();
  }

  /** Calls `fn` after bindings change (menus re-read `lookup`). */
  onChange(fn: () => void): () => void {
    this._listeners.push(fn);
    return () => void this._listeners.splice(this._listeners.indexOf(fn) >>> 0, 1);
  }

  /** Bindings that run `command`, highest precedence first; memoized until bindings change. */
  lookup(command: string, context?: ContextSource): readonly ResolvedBinding[] {
    this._ensure();
    let all = this._lookup.get(command);
    if (!all) {
      all = reversed(this._bound.filter((b) => b.command === command));
      this._lookup.set(command, all);
    }
    if (!context) return all;
    return all.filter((b) => {
      const i = this._bound.indexOf(b);
      return evalWhen(this._when, this._whenAt[i * 2]!, this._whenAt[i * 2 + 1]!, context);
    });
  }

  /** Every compiled binding, in registration order. */
  bindings(): readonly ResolvedBinding[] {
    this._ensure();
    return this._bound;
  }

  /** Resolves with the next keystroke on `target` as binding syntax, for "press a shortcut" UIs. */
  record(target: EventTarget): Promise<string> {
    return record(this, target);
  }

  /** Statically detected conflicts: same keys with overlapping when-clauses, and prefix shadowing. */
  conflicts(): Conflict[] {
    this._ensure();
    const out: Conflict[] = [];
    const byKey = new Map<string, ResolvedBinding[]>();
    for (const b of this._bound) {
      const list = byKey.get(b.key) ?? [];
      list.push(b);
      byKey.set(b.key, list);
    }
    for (const [key, list] of byKey) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]!;
          const b = list[j]!;
          if ((a.binding.priority ?? 0) === (b.binding.priority ?? 0) && (a.when === b.when || !a.when || !b.when)) {
            out.push({ kind: 'duplicate', key, bindings: [a, b] });
          }
        }
      }
      for (const [other, longer] of byKey) {
        if (other.startsWith(`${key} `)) out.push({ kind: 'prefix', key, bindings: [...list, ...longer] });
      }
    }
    return out;
  }

  /** Dev trace: the bindings considered for `event` at the start of a sequence, and why each did or didn't match. */
  explain(event: KeyEventLike, context?: ContextSource): Explanation[] {
    this._ensure();
    const out: Explanation[] = [];
    const ks = eventKeystroke(event, this._codeMode);
    for (let i = 0; i < this._bound.length; i++) {
      const b = this._bound[i]!;
      if (b.sequence[0] !== ks) continue;
      const result = b.sequence.length > 1
        ? 'prefix'
        : event.repeat && this._flags[i]! & FLAG_NO_REPEAT
          ? 'repeat'
          : evalWhen(this._when, this._whenAt[i * 2]!, this._whenAt[i * 2 + 1]!, context ?? null) ? 'match' : 'when';
      out.push({ binding: b, result });
    }
    return reversed(out);
  }

  private _push(binding: Binding, layer: string, handle: number): void {
    if (__DEV__ && !this.layers.includes(layer)) console.warn(`@glyphpad/keys: unknown layer "${layer}" (layers: ${this.layers.join(', ')})`);
    this._entries.push({ binding, layer, order: this._entries.length, handle });
    this._version++;
  }

  private _changed(): void {
    this._version++;
    for (const fn of this._listeners.slice()) fn();
  }

  /** @internal Compiles when bindings changed since the last compile. */
  _ensure(): void {
    if (this._compiled !== this._version) this._compile();
  }

  /** @cold */
  private _compile(): void {
    this._compiled = this._version;
    this._lookup.clear();
    const layerRank = (l: string) => this.layers.indexOf(l);
    const entries = this._entries.slice().sort((a, b) => layerRank(a.layer) - layerRank(b.layer) || a.order - b.order);
    const bound: ResolvedBinding[] = [];
    for (const e of entries) {
      const b = e.binding;
      const keyStr = platformKey(b.key, this.platform);
      const removing = b.command.startsWith('-');
      const seq = keyStr ? parseSequence(keyStr, this.platform) : null;
      if (keyStr && !seq) {
        if (__DEV__) console.warn(`@glyphpad/keys: can't parse key "${keyStr}" (${b.command})`);
        continue;
      }
      const key = seq ? sequenceString(seq, this.platform) : '';
      const when = (b.when ?? '').trim();
      if (removing) {
        const id = b.command.slice(1);
        for (let i = bound.length - 1; i >= 0; i--) {
          const o = bound[i]!;
          if (o.command === id && (!key || o.key === key) && (!b.when || o.when === when)) bound.splice(i, 1);
        }
        continue;
      }
      if (!seq) continue;
      bound.push({ binding: b, command: b.command, args: freeze(b.args), key, when, layer: e.layer, sequence: seq });
    }
    this._bound = bound;

    const p = this._when;
    p.names.length = p.strs.length = p.nums.length = p.res.length = 0;
    const code: number[] = [];
    const whenAt = new Int32Array(bound.length * 2);
    const flags = new Uint8Array(bound.length);
    for (let i = 0; i < bound.length; i++) {
      const b = bound[i]!;
      whenAt[i * 2] = code.length;
      compileWhen(b.when, p, code);
      whenAt[i * 2 + 1] = code.length;
      flags[i] = (b.binding.repeat === false ? FLAG_NO_REPEAT : 0) | (b.binding.preventDefault === false ? FLAG_NO_PREVENT : 0);
    }
    p.code = Int32Array.from(code);
    this._whenAt = whenAt;
    this._flags = flags;

    // Trie of sequences: state 0 is the root.
    const edges = new Map<string, number>();
    const cands: number[][] = [[]];
    const subs: number[][] = [[]];
    let hasPhysical = false;
    for (let i = 0; i < bound.length; i++) {
      let s = 0;
      for (const ks of bound[i]!.sequence) {
        if (ks & 0x8000) hasPhysical = true;
        const k = `${s},${ks}`;
        let n = edges.get(k);
        if (n === undefined) {
          n = cands.length;
          cands.push([]);
          subs.push([]);
          edges.set(k, n);
        }
        s = n;
        subs[s]!.push(i);
      }
      cands[s]!.push(i);
    }
    this._hasPhysical = hasPhysical;
    const prio = (i: number) => bound[i]!.binding.priority ?? 0;
    // Precedence: higher priority, then later layer and registration (bound is already in that order).
    const sortCands = (list: number[]) => list.sort((a, b) => prio(b) - prio(a) || b - a);
    const pack = (lists: number[][]): [Int32Array<ArrayBuffer>, Int32Array<ArrayBuffer>] => {
      const at = new Int32Array(lists.length + 1);
      let n = 0;
      for (let i = 0; i < lists.length; i++) {
        at[i] = n;
        n += lists[i]!.length;
      }
      at[lists.length] = n;
      return [at, Int32Array.from(lists.flatMap((l) => sortCands(l)))];
    };
    [this._candAt, this._cand] = pack(cands);
    [this._subAt, this._sub] = pack(subs);

    let size = 4;
    while (size < edges.size * 2) size *= 2;
    const table = new Int32Array(size * 3).fill(-1);
    const mask = size - 1;
    for (const [k, next] of edges) {
      const comma = k.indexOf(',');
      const s = Number(k.slice(0, comma));
      const ks = Number(k.slice(comma + 1));
      let h = hashEdge(s, ks) & mask;
      while (table[h * 3] !== -1) h = (h + 1) & mask;
      table[h * 3] = s;
      table[h * 3 + 1] = ks;
      table[h * 3 + 2] = next;
    }
    this._table = table;
    this._mask = mask;
  }
}

/** @hot */
export function hashEdge(state: number, ks: number): number {
  return Math.imul(state ^ Math.imul(ks, 0x9e3779b1), 0x85ebca6b) >>> 15;
}

export const FLAGS = { NO_REPEAT: FLAG_NO_REPEAT, NO_PREVENT: FLAG_NO_PREVENT } as const;

export function createKeymap(options?: KeymapOptions): Keymap {
  return new Keymap(options);
}
