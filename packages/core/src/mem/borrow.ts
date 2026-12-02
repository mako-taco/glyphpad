import { BorrowMutationError, StaleBorrowError, devOptions } from './dev.js';
import type { ReadonlyTypedArrayOf, TypedArray } from './readonly.js';

// Borrowed values (MEM-3, MEM-4, MEM-6).
//
// The core keeps ONE long-lived instance per payload kind and refills it before each delivery. A
// `BorrowSlot` wraps that instance:
//   lend(owner)  starts a delivery to `owner` (a plugin id) and returns the value to pass.
//   view(array)  returns a typed-array view to hand out during the delivery.
//   release()    ends the delivery.
//
// Production: lend() returns the raw instance, view() returns the array itself, release() only clears
// a field. Dev: lend() returns a read-only Proxy (cached per owner, so identity across deliveries
// holds) whose set/defineProperty/deleteProperty traps throw BorrowMutationError naming the owner,
// and whose every access throws StaleBorrowError unless the slot is currently lent to that owner.
// view() hands out a fresh copy that release() compares against the source; a mismatch throws
// BorrowMutationError naming the owner.
//
// Dev code lives in module-level functions called only under `if (__DEV__)`, so the production
// bundle tree-shakes it away (class methods can't be removed).

interface ViewRecord {
  source: TypedArray;
  copy: TypedArray;
}

interface DevState {
  proxies: Map<string, object>;
  nested: Map<string, WeakMap<object, object>>;
  views: ViewRecord[];
  viewCount: number;
}

export class BorrowSlot<T extends object> {
  /** The raw instance. Core code refills it between deliveries. */
  readonly value: T;
  readonly kind: string;
  /** @internal */
  _owner: string | null = null;
  /** @internal */
  _dev: DevState | null = null;

  constructor(value: T, kind: string) {
    this.value = value;
    this.kind = kind;
  }

  /** True while a delivery is in progress. */
  get active(): boolean {
    return this._owner !== null;
  }

  /** @hot Starts a delivery to `owner`. Returns the value to pass to the callback. */
  lend(owner: string): T {
    this._owner = owner;
    if (__DEV__ && devOptions.borrowChecks) return devProxyFor(this, owner);
    return this.value;
  }

  /** @hot Ends the current delivery. In dev, verifies that no handed-out typed-array view was written to. */
  release(): void {
    if (__DEV__ && devOptions.borrowChecks) devCheckViews(this);
    this._owner = null;
  }

  /**
   * @hot Returns `source` typed read-only for the current delivery. In dev it returns a copy that
   * release() compares against `source`.
   */
  view<A extends TypedArray>(source: A): ReadonlyTypedArrayOf<A> {
    if (__DEV__ && devOptions.borrowChecks) return devView(this, source);
    return source as unknown as ReadonlyTypedArrayOf<A>;
  }
}

function devState(slot: BorrowSlot<object>): DevState {
  return (slot._dev ??= { proxies: new Map(), nested: new Map(), views: [], viewCount: 0 });
}

function devView<A extends TypedArray>(slot: BorrowSlot<object>, source: A): ReadonlyTypedArrayOf<A> {
  const st = devState(slot);
  const copy = source.slice() as A;
  const rec = st.views[st.viewCount];
  if (rec) {
    rec.source = source;
    rec.copy = copy;
  } else {
    st.views.push({ source, copy });
  }
  st.viewCount++;
  return copy as unknown as ReadonlyTypedArrayOf<A>;
}

function devCheckViews(slot: BorrowSlot<object>): void {
  const st = slot._dev;
  if (!st) return;
  const n = st.viewCount;
  st.viewCount = 0;
  for (let i = 0; i < n; i++) {
    const { source, copy } = st.views[i]!;
    let changed = source.length !== copy.length;
    for (let j = 0; !changed && j < source.length; j++) {
      const a = source[j]!;
      const b = copy[j]!;
      changed = a !== b && !(a !== a && b !== b);
    }
    if (changed) {
      throw new BorrowMutationError(`${slot._owner ?? 'unknown'} wrote to a borrowed typed array from ${slot.kind}`);
    }
  }
}

function devProxyFor<T extends object>(slot: BorrowSlot<T>, owner: string): T {
  const st = devState(slot);
  let p = st.proxies.get(owner);
  if (!p) {
    p = devMakeProxy(slot, slot.value, owner);
    st.proxies.set(owner, p);
  }
  return p as T;
}

function devMakeProxy<O extends object>(slot: BorrowSlot<object>, target: O, owner: string): O {
  const check = () => {
    if (slot._owner !== owner) {
      throw new StaleBorrowError(`${owner} used a borrowed ${slot.kind} after its callback returned`);
    }
  };
  const deny = (what: string) => (): never => {
    throw new BorrowMutationError(`${owner} tried to ${what} a borrowed ${slot.kind}`);
  };
  const bound = new Map<PropertyKey, unknown>();
  return new Proxy(target, {
    get(t, key) {
      check();
      const v: unknown = Reflect.get(t, key, t);
      if (typeof v === 'function') {
        // Methods run against the raw target so internal reads stay fast and don't hit the traps.
        let b = bound.get(key);
        if (!b) {
          b = (v as (...a: unknown[]) => unknown).bind(t);
          bound.set(key, b);
        }
        return b;
      }
      if (v !== null && typeof v === 'object') {
        if (ArrayBuffer.isView(v) && !(v instanceof DataView)) return devView(slot, v as TypedArray);
        return devNestedProxy(slot, v, owner);
      }
      return v;
    },
    has(t, key) {
      check();
      return Reflect.has(t, key);
    },
    ownKeys(t) {
      check();
      return Reflect.ownKeys(t);
    },
    getOwnPropertyDescriptor(t, key) {
      check();
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
    set: deny('write to'),
    defineProperty: deny('define a property on'),
    deleteProperty: deny('delete a property of'),
    setPrototypeOf: deny('change the prototype of'),
  });
}

function devNestedProxy(slot: BorrowSlot<object>, v: object, owner: string): object {
  const st = devState(slot);
  let nested = st.nested.get(owner);
  if (!nested) {
    nested = new WeakMap();
    st.nested.set(owner, nested);
  }
  let p = nested.get(v);
  if (!p) {
    p = devMakeProxy(slot, v, owner);
    nested.set(v, p);
  }
  return p;
}
