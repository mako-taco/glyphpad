import { PoolHandleError } from './dev.js';

// ArrayBuffer size-class pool (MEM-8): power-of-two classes from 1 KB to 4 MB, at most `perClass`
// free buffers kept per class, and at most `retainBytes` held free in total. Larger requests are
// allocated and dropped without pooling.

const MIN_SHIFT = 10;
const MAX_SHIFT = 22;

export interface BufferPoolOptions {
  readonly perClass?: number;
  readonly retainBytes?: number;
}

export class BufferPool {
  private readonly _free: ArrayBuffer[][] = [];
  private readonly _perClass: number;
  private readonly _retainBytes: number;
  private _retained = 0;
  private _live = 0;
  /** Dev: buffers currently sitting in the free lists, to catch double release. */
  private readonly _freeSet: WeakSet<ArrayBuffer> | null = __DEV__ ? new WeakSet() : null;

  constructor(options: BufferPoolOptions = {}) {
    this._perClass = options.perClass ?? 4;
    this._retainBytes = options.retainBytes ?? 32 * 1024 * 1024;
    for (let s = MIN_SHIFT; s <= MAX_SHIFT; s++) this._free.push([]);
  }

  /** Bytes held in free lists. */
  get retainedBytes(): number {
    return this._retained;
  }

  /** Buffers handed out and not yet released. */
  get live(): number {
    return this._live;
  }

  /** Size class (byte length) a request for `bytes` is served from. */
  static classSize(bytes: number): number {
    return 1 << classShift(bytes);
  }

  /** Returns a buffer of at least `bytes` bytes. Its contents are unspecified. */
  acquire(bytes: number): ArrayBuffer {
    this._live++;
    const shift = classShift(bytes);
    if (shift > MAX_SHIFT) return new ArrayBuffer(bytes);
    const list = this._free[shift - MIN_SHIFT]!;
    const buf = list.pop();
    if (buf) {
      this._retained -= buf.byteLength;
      if (__DEV__) this._freeSet!.delete(buf);
      return buf;
    }
    return new ArrayBuffer(1 << shift);
  }

  /** Returns a buffer to the pool. It must not be used afterwards; dev builds poison it. */
  release(buf: ArrayBuffer): void {
    if (__DEV__) {
      if (this._freeSet!.has(buf)) throw new PoolHandleError('BufferPool: buffer released twice');
      new Uint8Array(buf).fill(0xa5);
    }
    this._live--;
    const len = buf.byteLength;
    const shift = Math.log2(len);
    if (!Number.isInteger(shift) || shift < MIN_SHIFT || shift > MAX_SHIFT) return;
    const list = this._free[shift - MIN_SHIFT]!;
    if (list.length >= this._perClass || this._retained + len > this._retainBytes) return;
    list.push(buf);
    this._retained += len;
    if (__DEV__) this._freeSet!.add(buf);
  }

  /** Idle-time trim: drops free buffers until at most `maxBytes` are retained. */
  trim(maxBytes = 0): void {
    for (let i = this._free.length - 1; i >= 0 && this._retained > maxBytes; i--) {
      const list = this._free[i]!;
      while (list.length > 0 && this._retained > maxBytes) {
        const buf = list.pop()!;
        this._retained -= buf.byteLength;
        if (__DEV__) this._freeSet!.delete(buf);
      }
    }
  }
}

function classShift(bytes: number): number {
  if (bytes <= 1 << MIN_SHIFT) return MIN_SHIFT;
  return 32 - Math.clz32(bytes - 1);
}
