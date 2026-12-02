import { Facet } from '../state/extension.js';
import type { EditorView } from './editor-view.js';

// Context keys (plan §8.3): a small typed store of named values, the input to a binding layer's
// when-clauses. Values live in struct-of-arrays slots (numbers and booleans in a Float64Array,
// strings in a parallel array), so `get` is a map lookup and an array read.

export type ContextKeyType = 'boolean' | 'number' | 'string';
export type ContextValue = boolean | number | string;

export interface ContextKeyInfo {
  readonly name: string;
  readonly type: ContextKeyType;
  readonly description: string;
}

export interface ContextKeySpec<T extends ContextValue = ContextValue> {
  readonly name: string;
  readonly type: ContextKeyType;
  readonly description?: string;
  /** Recomputed after each view update while the key is read or subscribed to. */
  readonly compute: (view: EditorView) => T;
}

/** Plugin context keys: `contextKey.of({ name, type, compute })`. */
export const contextKey = Facet.define<ContextKeySpec, readonly ContextKeySpec[]>({ name: 'contextKey' });

export type ContextListener = (name: string, value: ContextValue) => void;

const TYPE_BOOL = 0;
const TYPE_NUM = 1;
const TYPE_STR = 2;

function typeCode(t: ContextKeyType): number {
  return t === 'boolean' ? TYPE_BOOL : t === 'number' ? TYPE_NUM : TYPE_STR;
}

export class ContextKeys {
  private readonly _slots = new Map<string, number>();
  private readonly _info: ContextKeyInfo[] = [];
  private _types = new Uint8Array(32);
  private _nums = new Float64Array(32);
  private readonly _strs: string[] = [];
  private readonly _subs = new Map<number, ContextListener[]>();
  private readonly _any: ContextListener[] = [];
  /** @internal Runs before reads when values may be stale (plugin keys are computed lazily). */
  _refresh: (() => void) | null = null;
  /** @internal */
  _stale = false;

  /** Declares a key (idempotent for the same type). Returns its slot. */
  declare(name: string, type: ContextKeyType, description = ''): number {
    const existing = this._slots.get(name);
    if (existing !== undefined) {
      if (this._info[existing]!.type !== type) throw new TypeError(`context key ${name} is declared as ${this._info[existing]!.type}`);
      return existing;
    }
    const slot = this._info.length;
    if (slot === this._types.length) this._grow();
    this._slots.set(name, slot);
    this._info.push({ name, type, description });
    this._types[slot] = typeCode(type);
    this._strs.push('');
    return slot;
  }

  has(name: string): boolean {
    return this._slots.has(name);
  }

  /** The key's value, or undefined when it isn't declared. */
  get(name: string): ContextValue | undefined {
    const slot = this._slots.get(name);
    if (slot === undefined) return undefined;
    if (this._stale && this._refresh) this._refresh();
    return this._read(slot);
  }

  /** Declared keys, for binding UIs and when-clause validation. */
  list(): readonly ContextKeyInfo[] {
    return this._info;
  }

  /** Calls `fn(name, value)` when the key (or any key, with `'*'`) changes. Returns an unsubscribe function. */
  subscribe(name: string, fn: ContextListener): () => void {
    let list: ContextListener[];
    if (name === '*') list = this._any;
    else {
      const slot = this._slots.get(name) ?? this.declare(name, 'boolean');
      list = this._subs.get(slot) ?? [];
      this._subs.set(slot, list);
    }
    list.push(fn);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  /** Whether anyone listens (the view then refreshes eagerly after updates). */
  get observed(): boolean {
    return this._any.length > 0 || this._subs.size > 0;
  }

  /** Sets a key's value, declaring it when needed, and notifies listeners on change. */
  set(name: string, value: ContextValue): void {
    const slot = this._slots.get(name) ?? this.declare(name, typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'boolean');
    this.setSlot(slot, value);
  }

  /** @internal */
  setSlot(slot: number, value: ContextValue): void {
    const t = this._types[slot]!;
    if (t === TYPE_STR) {
      const v = String(value);
      if (this._strs[slot] === v) return;
      this._strs[slot] = v;
    } else {
      const v = typeof value === 'number' ? value : value ? 1 : 0;
      if (this._nums[slot] === v) return;
      this._nums[slot] = v;
    }
    if (this._any.length === 0 && !this._subs.has(slot)) return;
    this._notify(slot);
  }

  private _read(slot: number): ContextValue {
    const t = this._types[slot]!;
    if (t === TYPE_STR) return this._strs[slot]!;
    if (t === TYPE_BOOL) return this._nums[slot] !== 0;
    return this._nums[slot]!;
  }

  /** @cold */
  private _notify(slot: number): void {
    const name = this._info[slot]!.name;
    const value = this._read(slot);
    const list = this._subs.get(slot);
    if (list) for (const fn of list.slice()) fn(name, value);
    for (const fn of this._any.slice()) fn(name, value);
  }

  /** @cold */
  private _grow(): void {
    const t = new Uint8Array(this._types.length * 2);
    t.set(this._types);
    this._types = t;
    const n = new Float64Array(this._nums.length * 2);
    n.set(this._nums);
    this._nums = n;
  }
}

/** Platform of the running browser (for `isMac` / `isWindows` / `isLinux`). */
export function detectPlatform(): 'mac' | 'windows' | 'linux' | 'other' {
  const nav = globalThis.navigator as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  const p = (nav?.userAgentData?.platform || nav?.platform || '').toLowerCase();
  if (p.includes('mac') || p.includes('iphone') || p.includes('ipad')) return 'mac';
  if (p.includes('win')) return 'windows';
  if (p.includes('linux') || p.includes('x11')) return 'linux';
  return 'other';
}
