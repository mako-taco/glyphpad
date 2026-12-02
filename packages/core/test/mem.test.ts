import { describe, expect, it } from 'vitest';
import { BorrowSlot, BufferPool, FrameArena, GrowableArray, HandlePool, ownerId, type PoolStats } from '../src/index.js';

// Semantics shared by dev and production builds.

describe('HandlePool', () => {
  it('hands out generational handles and reuses slots', () => {
    const pool = new HandlePool({ name: 'rows', initial: 2 });
    const a = pool.acquire();
    const b = pool.acquire();
    expect(pool.index(a)).toBe(0);
    expect(pool.index(b)).toBe(1);
    pool.release(a);
    expect(pool.isValid(a)).toBe(false);
    const c = pool.acquire();
    expect(pool.index(c)).toBe(0);
    expect(c).not.toBe(a);
    expect(pool.isValid(c)).toBe(true);
    expect(c >>> 24).toBe(1);
  });

  it('grows geometrically, notifies parallel columns, and respects the cap', () => {
    const sizes: number[] = [];
    const pool = new HandlePool({ name: 'p', initial: 4, growth: 1.5, cap: 10, onResize: (n) => sizes.push(n) });
    for (let i = 0; i < 10; i++) pool.acquire();
    expect(sizes).toEqual([6, 9, 10]);
    expect(() => pool.acquire()).toThrow(RangeError);
  });

  it('tracks owners, stats and trims free tail slots', () => {
    const pool = new HandlePool({ name: 'p', initial: 4 });
    const plugin = ownerId('test.plugin');
    const hs = [pool.acquire(plugin), pool.acquire(plugin), pool.acquire(), pool.acquire()];
    for (let i = 0; i < 4; i++) pool.acquire();
    expect(pool.outstanding(plugin)).toBe(2);
    expect(pool.releaseOwner(plugin)).toBe(2);
    expect(pool.isValid(hs[0]!)).toBe(false);
    const stats: PoolStats = { name: '', capacity: 0, live: 0, free: 0, highWater: 0 };
    expect(pool.stats(stats)).toBe(stats);
    expect(stats).toMatchObject({ name: 'p', live: 6, highWater: 8 });
    pool.trim(2);
    expect(pool.capacity).toBe(8);
    expect(pool.isValid(hs[3]!)).toBe(true);
  });

  it('a trimmed and regrown slot cannot revalidate an old handle', () => {
    const pool = new HandlePool({ name: 'p', initial: 4 });
    const handles = [pool.acquire(), pool.acquire(), pool.acquire(), pool.acquire()];
    pool.release(handles[3]!);
    pool.release(handles[2]!);
    pool.trim(2);
    expect(pool.capacity).toBe(2);
    const again = pool.acquire();
    expect(pool.index(again)).toBe(2);
    expect(pool.isValid(handles[2]!)).toBe(false);
  });
});

describe('FrameArena', () => {
  it('bump-allocates aligned offsets and resets per frame', () => {
    const arena = new FrameArena({ initialBytes: 64, onOverflow: () => {} });
    const a = arena.alloc32(3);
    const b = arena.alloc16(1);
    const c = arena.alloc8(3);
    expect(a).toBe(0);
    expect(b * 2).toBe(16);
    expect(c).toBe(24);
    arena.u32[a] = 7;
    const d = arena.alloc64(10); // forces growth
    expect(arena.byteLength).toBeGreaterThanOrEqual(112);
    expect(arena.u32[a]).toBe(7);
    arena.f64[d] = 1.5;
    expect(arena.used).toBe(112);
    const epoch = arena.epoch;
    arena.reset();
    expect(arena.used).toBe(0);
    expect(arena.epoch).toBe(epoch + 1);
    expect(arena.highWater).toBe(112);
  });

  it('enforces its cap', () => {
    const arena = new FrameArena({ initialBytes: 64, capBytes: 128, onOverflow: () => {} });
    arena.allocBytes(100);
    expect(arena.byteLength).toBe(128);
    expect(() => arena.allocBytes(100)).toThrow(RangeError);
  });
});

describe('BufferPool', () => {
  it('serves power-of-two classes and reuses released buffers', () => {
    const pool = new BufferPool({ perClass: 1 });
    expect(BufferPool.classSize(1)).toBe(1024);
    expect(BufferPool.classSize(1025)).toBe(2048);
    const a = pool.acquire(3000);
    expect(a.byteLength).toBe(4096);
    pool.release(a);
    expect(pool.retainedBytes).toBe(4096);
    expect(pool.acquire(4000)).toBe(a);
    const b = pool.acquire(4096);
    const c = pool.acquire(4096);
    pool.release(b);
    pool.release(c); // over the per-class limit: dropped
    expect(pool.retainedBytes).toBe(4096);
    pool.trim();
    expect(pool.retainedBytes).toBe(0);
    expect(pool.acquire(8 * 1024 * 1024).byteLength).toBe(8 * 1024 * 1024);
  });
});

describe('GrowableArray', () => {
  it('grows and keeps values', () => {
    const g = new GrowableArray(Uint32Array, 2);
    for (let i = 0; i < 100; i++) g.push(i);
    expect(g.length).toBe(100);
    expect(g.data[99]).toBe(99);
    g.clear();
    expect(g.length).toBe(0);
  });
});

describe('BorrowSlot (both builds)', () => {
  interface Payload {
    readonly frame: number;
  }
  it('is the same value for the same owner across deliveries (MEM-3 identity)', () => {
    const raw = { frame: 0 };
    const slot = new BorrowSlot<Payload>(raw, 'FrameInfo');
    const first = slot.lend('p');
    slot.release();
    raw.frame = 1;
    const second = slot.lend('p');
    expect(second).toBe(first);
    expect(second.frame).toBe(1);
    slot.release();
    if (!__DEV__) expect(first).toBe(raw);
  });

  it('views read the source data', () => {
    const src = Uint32Array.of(1, 2, 3);
    const slot = new BorrowSlot({}, 'rows');
    slot.lend('p');
    const v = slot.view(src);
    expect(v[2]).toBe(3);
    expect(v.length).toBe(3);
    slot.release();
    if (!__DEV__) expect(v).toBe(src);
  });
});
