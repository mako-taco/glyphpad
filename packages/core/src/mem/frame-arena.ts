// Frame arena (MEM-8): a bump allocator for per-frame scratch, reset at the end of every frame.
//
// It hands out element OFFSETS into shared views (`u32`, `i32`, `f32`, `u16`, `u8`) of one buffer
// rather than view objects, so allocating creates no JS objects. Allocations are 8-byte aligned.
// On overflow the buffer doubles (up to the cap) and old contents are copied, so offsets stay valid
// for the rest of the frame, but the view properties are replaced: re-read `arena.u32` etc. after
// any alloc. Memory is invalid after reset(); dev builds poison it.

export interface FrameArenaOptions {
  /** Initial size in bytes. */
  readonly initialBytes?: number;
  /** Maximum size in bytes. Default 16 MB. */
  readonly capBytes?: number;
  /** Dev: called when the arena grows during a frame. */
  readonly onOverflow?: (newBytes: number) => void;
}

const POISON_U32 = 0xdeadbeef;

export class FrameArena {
  private _buffer: ArrayBuffer;
  u8: Uint8Array;
  u16: Uint16Array;
  u32: Uint32Array;
  i32: Int32Array;
  f32: Float32Array;
  f64: Float64Array;
  /** Bytes in use this frame. */
  private _top = 0;
  private _highWater = 0;
  private readonly _cap: number;
  private readonly _onOverflow: ((newBytes: number) => void) | undefined;
  /** Incremented on every reset, so dev code can detect offsets kept across frames. */
  epoch = 0;

  constructor(options: FrameArenaOptions = {}) {
    const initial = align8(Math.max(64, options.initialBytes ?? 64 * 1024));
    this._cap = options.capBytes ?? 16 * 1024 * 1024;
    this._onOverflow = options.onOverflow;
    this._buffer = new ArrayBuffer(initial);
    this.u8 = new Uint8Array(this._buffer);
    this.u16 = new Uint16Array(this._buffer);
    this.u32 = new Uint32Array(this._buffer);
    this.i32 = new Int32Array(this._buffer);
    this.f32 = new Float32Array(this._buffer);
    this.f64 = new Float64Array(this._buffer);
  }

  get byteLength(): number {
    return this._buffer.byteLength;
  }

  get used(): number {
    return this._top;
  }

  get highWater(): number {
    return this._highWater;
  }

  /** @hot Allocates `bytes` and returns the byte offset. */
  allocBytes(bytes: number): number {
    const offset = this._top;
    const end = offset + align8(bytes);
    if (end > this._buffer.byteLength) this._grow(end);
    this._top = end;
    if (end > this._highWater) this._highWater = end;
    return offset;
  }

  /** @hot Allocates `n` 32-bit elements; returns the element offset into `u32` / `i32` / `f32`. */
  alloc32(n: number): number {
    return this.allocBytes(n * 4) >> 2;
  }

  /** @hot Allocates `n` 16-bit elements; returns the element offset into `u16`. */
  alloc16(n: number): number {
    return this.allocBytes(n * 2) >> 1;
  }

  /** @hot Allocates `n` bytes; returns the element offset into `u8`. */
  alloc8(n: number): number {
    return this.allocBytes(n);
  }

  /** @hot Allocates `n` 64-bit floats; returns the element offset into `f64`. */
  alloc64(n: number): number {
    return this.allocBytes(n * 8) >> 3;
  }

  /** @hot Ends the frame: everything allocated becomes invalid. */
  reset(): void {
    if (__DEV__) this.u32.fill(POISON_U32, 0, this._top >> 2);
    this._top = 0;
    this.epoch++;
  }

  private _grow(needed: number): void {
    let size = this._buffer.byteLength;
    while (size < needed) size *= 2;
    if (size > this._cap) {
      if (needed > this._cap) throw new RangeError(`FrameArena: ${needed} bytes exceeds the ${this._cap}-byte cap`);
      size = this._cap;
    }
    // mem-allow: doubling on overflow, logged in dev; steady-state frames never get here
    const next = new ArrayBuffer(size);
    // mem-allow: same growth path
    new Uint8Array(next).set(this.u8.subarray(0, this._top));
    this._buffer = next;
    // mem-allow: same growth path
    this.u8 = new Uint8Array(next);
    // mem-allow: same growth path
    this.u16 = new Uint16Array(next);
    // mem-allow: same growth path
    this.u32 = new Uint32Array(next);
    // mem-allow: same growth path
    this.i32 = new Int32Array(next);
    // mem-allow: same growth path
    this.f32 = new Float32Array(next);
    // mem-allow: same growth path
    this.f64 = new Float64Array(next);
    if (__DEV__) {
      if (this._onOverflow) this._onOverflow(size);
      else console.warn(`[glyphpad] frame arena overflow: grew to ${size} bytes`);
    }
  }
}

function align8(n: number): number {
  return (n + 7) & ~7;
}
