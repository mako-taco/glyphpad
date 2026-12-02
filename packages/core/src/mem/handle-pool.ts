import { PoolHandleError, PoolLeakError, StaleBorrowError, devOptions } from './dev.js';

// Generational integer-handle pool (MEM-8). A handle is `index | generation << 24`, stored as an
// unsigned 32-bit number: up to 16M live slots, 256 generations per slot before reuse wraps.
// Handles are released exactly once by whoever acquired them; generation checks catch stale use.

const INDEX_BITS = 24;
const INDEX_MASK = (1 << INDEX_BITS) - 1;
const GEN_MUL = 1 << INDEX_BITS;

export interface HandlePoolOptions {
  readonly name: string;
  /** Initial capacity (slots). */
  readonly initial?: number;
  /** Capacity multiplier on growth. Default 1.5. */
  readonly growth?: number;
  /** Hard capacity limit. Acquiring past it throws. */
  readonly cap?: number;
  /** Called with the new capacity whenever the pool grows, so parallel columns can grow with it. */
  readonly onResize?: (capacity: number) => void;
  /** Dev only: called on release so owners can poison the slot's columns (NaN numeric fields). */
  readonly poison?: (index: number) => void;
}

/** Live/free/high-water counts, filled into a caller-provided object (MEM-7). */
export interface PoolStats {
  name: string;
  capacity: number;
  live: number;
  free: number;
  highWater: number;
}

/** Owner ids are interned once per owner (a core subsystem or plugin id). */
const ownerNames: string[] = ['core'];
const ownerIds = new Map<string, number>([['core', 0]]);

/** Cold: interns an owner name. Id 0 is `core`. */
export function ownerId(name: string): number {
  let id = ownerIds.get(name);
  if (id === undefined) {
    id = ownerNames.length;
    ownerNames.push(name);
    ownerIds.set(name, id);
  }
  return id;
}

export function ownerName(id: number): string {
  return ownerNames[id] ?? `owner#${id}`;
}

export class HandlePool {
  readonly name: string;
  private _capacity: number;
  private readonly _growth: number;
  private readonly _cap: number;
  private readonly _onResize: ((capacity: number) => void) | undefined;
  private readonly _poison: ((index: number) => void) | undefined;
  /** Generation per slot. Never shrinks, so a trimmed and regrown slot can't revalidate an old handle. */
  private _gen: Uint8Array;
  /** 1 while the slot is live. */
  private _live: Uint8Array;
  private _owner: Uint16Array;
  /** Stack of free slot indices. */
  private _free: Int32Array;
  private _freeCount = 0;
  /** Slots below this index have been handed out at least once. */
  private _next = 0;
  private _liveCount = 0;
  private _highWater = 0;
  /** @internal dev: acquisitions counted for stack sampling */
  _acquireCount = 0;
  /** @internal dev: sampled acquire stacks by slot index */
  _stacks: Map<number, string> | null = null;

  constructor(options: HandlePoolOptions) {
    this.name = options.name;
    const initial = Math.max(1, options.initial ?? 16);
    this._capacity = initial;
    this._growth = Math.max(1.25, options.growth ?? 1.5);
    this._cap = Math.min(options.cap ?? INDEX_MASK + 1, INDEX_MASK + 1);
    this._onResize = options.onResize;
    this._poison = options.poison;
    this._gen = new Uint8Array(initial);
    this._live = new Uint8Array(initial);
    this._owner = new Uint16Array(initial);
    this._free = new Int32Array(initial);
  }

  get capacity(): number {
    return this._capacity;
  }

  get live(): number {
    return this._liveCount;
  }

  get highWater(): number {
    return this._highWater;
  }

  /** @hot Acquires a slot for `owner` (an id from `ownerId`). Returns its handle. */
  acquire(owner = 0): number {
    let index: number;
    if (this._freeCount > 0) {
      index = this._free[--this._freeCount]!;
    } else {
      if (this._next === this._capacity) this._grow();
      index = this._next++;
    }
    this._live[index] = 1;
    this._owner[index] = owner;
    this._liveCount++;
    if (this._liveCount > this._highWater) this._highWater = this._liveCount;
    if (__DEV__) devSampleStack(this, index);
    return (index + this._gen[index]! * GEN_MUL) >>> 0;
  }

  /** @hot Releases a handle. Double release or a stale handle throws in dev. */
  release(handle: number): void {
    const index = handle & INDEX_MASK;
    if (__DEV__) {
      if (!this.isValid(handle)) {
        throw new PoolHandleError(`${this.name}: released a stale or already-released handle ${handle}`);
      }
      this._stacks?.delete(index);
      if (this._poison) this._poison(index);
    }
    this._live[index] = 0;
    this._gen[index] = (this._gen[index]! + 1) & 0xff;
    this._free[this._freeCount++] = index;
    this._liveCount--;
  }

  /** @hot True when `handle` refers to a live slot of the current generation. */
  isValid(handle: number): boolean {
    const index = handle & INDEX_MASK;
    return (
      index < this._next && this._live[index] === 1 && this._gen[index] === Math.floor(handle / GEN_MUL) % 256
    );
  }

  /** @hot Returns the slot index of a handle, for indexing parallel columns. Stale handles throw in dev. */
  index(handle: number): number {
    if (__DEV__ && !this.isValid(handle)) {
      throw new StaleBorrowError(`${this.name}: handle ${handle} is stale (released or from an older generation)`);
    }
    return handle & INDEX_MASK;
  }

  /** Owner id of a live handle. */
  ownerOf(handle: number): number {
    return this._owner[handle & INDEX_MASK]!;
  }

  /** Number of live handles held by `owner`. */
  outstanding(owner: number): number {
    let n = 0;
    for (let i = 0; i < this._next; i++) if (this._live[i] === 1 && this._owner[i] === owner) n++;
    return n;
  }

  /**
   * Called when an owner (plugin) is destroyed. Dev: throws a leak error if the owner still holds
   * handles, with a sampled acquire stack. Production: releases them silently.
   */
  assertNoLeaks(owner: number): void {
    for (let i = 0; i < this._next; i++) {
      if (this._live[i] !== 1 || this._owner[i] !== owner) continue;
      if (__DEV__) {
        const stack = this._stacks?.get(i);
        throw new PoolLeakError(
          `${this.name}: ${this.outstanding(owner)} handle(s) still held by ${ownerName(owner)} at destroy` +
            (stack ? `\nSampled acquire stack:\n${stack}` : ''),
        );
      }
      this.release((i + this._gen[i]! * GEN_MUL) >>> 0);
    }
  }

  /** Releases every handle held by `owner`. */
  releaseOwner(owner: number): number {
    let n = 0;
    for (let i = 0; i < this._next; i++) {
      if (this._live[i] === 1 && this._owner[i] === owner) {
        this.release((i + this._gen[i]! * GEN_MUL) >>> 0);
        n++;
      }
    }
    return n;
  }

  /**
   * Idle-time trim: shrinks capacity toward `target` slots by dropping free slots at the top of the
   * index range. Live slots are never moved, so capacity can't drop below the highest live index + 1.
   */
  trim(target: number): void {
    let top = this._next;
    while (top > 0 && this._live[top - 1] !== 1) top--;
    const newCap = Math.max(1, Math.ceil(target), top);
    if (newCap >= this._capacity) return;
    let w = 0;
    for (let i = 0; i < this._freeCount; i++) {
      const idx = this._free[i]!;
      if (idx < newCap) this._free[w++] = idx;
    }
    this._freeCount = w;
    if (this._next > newCap) this._next = newCap;
    this._capacity = newCap;
    this._live = this._live.slice(0, newCap);
    this._owner = this._owner.slice(0, newCap);
    this._free = this._free.slice(0, newCap);
    // _gen keeps its full length on purpose.
    this._onResize?.(newCap);
  }

  /** Fills `out` with pool statistics. */
  stats(out: PoolStats): PoolStats {
    out.name = this.name;
    out.capacity = this._capacity;
    out.live = this._liveCount;
    out.free = this._capacity - this._liveCount;
    out.highWater = this._highWater;
    return out;
  }

  private _grow(): void {
    if (this._capacity >= this._cap) {
      throw new RangeError(`${this.name}: pool cap of ${this._cap} slots reached`);
    }
    const cap = Math.min(this._cap, Math.max(this._capacity + 1, Math.ceil(this._capacity * this._growth)));
    // mem-allow: geometric growth, amortized O(1) per acquire
    const live = new Uint8Array(cap);
    live.set(this._live);
    this._live = live;
    // mem-allow: geometric growth
    const owner = new Uint16Array(cap);
    owner.set(this._owner);
    this._owner = owner;
    // mem-allow: geometric growth
    const free = new Int32Array(cap);
    free.set(this._free.subarray(0, this._freeCount));
    this._free = free;
    if (this._gen.length < cap) {
      // mem-allow: geometric growth
      const gen = new Uint8Array(cap);
      gen.set(this._gen);
      this._gen = gen;
    }
    this._capacity = cap;
    this._onResize?.(cap);
  }

}

function devSampleStack(pool: HandlePool, index: number): void {
  const rate = devOptions.poolStackSampleRate;
  if (rate <= 0 || pool._acquireCount++ % rate !== 0) return;
  (pool._stacks ??= new Map()).set(index, new Error('acquired here').stack ?? '');
}
