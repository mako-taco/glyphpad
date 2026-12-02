import type { TypedArray } from './readonly.js';

type TypedArrayCtor<A extends TypedArray> = { new (length: number): A; readonly BYTES_PER_ELEMENT: number };

/**
 * A typed array with a length and geometric growth. `data` is replaced on growth, so hot code must
 * re-read it after any push / ensureCapacity.
 */
export class GrowableArray<A extends TypedArray> {
  data: A;
  length = 0;
  private readonly _ctor: TypedArrayCtor<A>;

  constructor(ctor: TypedArrayCtor<A>, initialCapacity = 16) {
    this._ctor = ctor;
    this.data = new ctor(Math.max(1, initialCapacity));
  }

  get capacity(): number {
    return this.data.length;
  }

  /** @hot */
  push(v: number): void {
    if (this.length === this.data.length) this._grow(this.length + 1);
    this.data[this.length++] = v;
  }

  /** @hot */
  ensureCapacity(n: number): void {
    if (n > this.data.length) this._grow(n);
  }

  /** @hot */
  clear(): void {
    this.length = 0;
  }

  private _grow(min: number): void {
    let cap = this.data.length;
    while (cap < min) cap = Math.ceil(cap * 1.5) + 1;
    const next = new this._ctor(cap);
    next.set(this.data);
    this.data = next;
  }
}
