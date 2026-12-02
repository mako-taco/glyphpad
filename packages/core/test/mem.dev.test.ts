import { describe, expect, it, vi } from 'vitest';
import {
  BorrowMutationError,
  BorrowSlot,
  BufferPool,
  FrameArena,
  HandlePool,
  PoolHandleError,
  PoolLeakError,
  StaleBorrowError,
  devOptions,
  ownerId,
} from '../src/index.js';

// Dev-only checks (MEM-6). This file runs only with __DEV__ = true.

interface Info {
  readonly frame: number;
  readonly velocity: Float32Array;
  readonly nested: { readonly depth: number };
  describe(): string;
}

function makeSlot() {
  const raw = {
    frame: 1,
    velocity: Float32Array.of(0, 2),
    nested: { depth: 3 },
    describe(this: { frame: number }) {
      return `frame ${this.frame}`;
    },
  };
  return { raw, slot: new BorrowSlot<Info>(raw, 'FrameInfo') };
}

describe('borrow checks (dev)', () => {
  it('throws on writes, naming the plugin', () => {
    const { slot } = makeSlot();
    const v = slot.lend('motion-blur');
    expect(() => {
      (v as { frame: number }).frame = 2;
    }).toThrow(BorrowMutationError);
    expect(() => {
      (v as { frame: number }).frame = 2;
    }).toThrow(/motion-blur/);
    expect(() => delete (v as { frame?: number }).frame).toThrow(BorrowMutationError);
    expect(() => Object.defineProperty(v, 'x', { value: 1 })).toThrow(BorrowMutationError);
    expect(() => {
      (v.nested as { depth: number }).depth = 4;
    }).toThrow(BorrowMutationError);
    slot.release();
  });

  it('throws StaleBorrowError when used after the callback returned', () => {
    const { slot } = makeSlot();
    const v = slot.lend('lint');
    const nested = v.nested;
    expect(v.frame).toBe(1);
    expect(v.describe()).toBe('frame 1');
    slot.release();
    expect(() => v.frame).toThrow(StaleBorrowError);
    expect(() => nested.depth).toThrow(StaleBorrowError);
    // A value lent to one plugin is stale inside another plugin's delivery.
    slot.lend('other');
    expect(() => v.frame).toThrow(/lint used a borrowed FrameInfo/);
    slot.release();
  });

  it('copy-compares typed-array views and reports the mutating plugin', () => {
    const { slot, raw } = makeSlot();
    const v = slot.lend('vim');
    const vel = v.velocity;
    expect(vel).not.toBe(raw.velocity);
    expect(vel[1]).toBe(2);
    (vel as Float32Array)[1] = 9;
    expect(() => slot.release()).toThrow(/vim wrote to a borrowed typed array/);
    expect(raw.velocity[1]).toBe(2);

    const s2 = new BorrowSlot({}, 'rows');
    s2.lend('ok');
    const view = s2.view(Float64Array.of(NaN, 1));
    expect(view[1]).toBe(1);
    expect(() => s2.release()).not.toThrow();
  });

  it('can be switched off for profiling', () => {
    const { slot, raw } = makeSlot();
    devOptions.borrowChecks = false;
    try {
      expect(slot.lend('p')).toBe(raw);
      slot.release();
    } finally {
      devOptions.borrowChecks = true;
    }
  });
});

describe('pool checks (dev)', () => {
  it('double release and stale handles throw', () => {
    const pool = new HandlePool({ name: 'rows' });
    const h = pool.acquire();
    pool.release(h);
    expect(() => pool.release(h)).toThrow(PoolHandleError);
    expect(() => pool.index(h)).toThrow(StaleBorrowError);
  });

  it('reports leaks with a sampled acquire stack', () => {
    const pool = new HandlePool({ name: 'targets' });
    const plugin = ownerId('leaky.plugin');
    const prev = devOptions.poolStackSampleRate;
    devOptions.poolStackSampleRate = 1;
    try {
      pool.acquire(plugin);
      expect(() => pool.assertNoLeaks(plugin)).toThrow(PoolLeakError);
      expect(() => pool.assertNoLeaks(plugin)).toThrow(/leaky\.plugin[\s\S]*acquired here/);
      pool.releaseOwner(plugin);
      expect(() => pool.assertNoLeaks(plugin)).not.toThrow();
    } finally {
      devOptions.poolStackSampleRate = prev;
    }
  });

  it('poisons released slots', () => {
    const col = new Float32Array(4).fill(1);
    const pool = new HandlePool({ name: 'p', initial: 4, poison: (i) => (col[i] = NaN) });
    const h = pool.acquire();
    pool.release(h);
    expect(col[0]).toBeNaN();
  });

  it('buffer pool catches double release and poisons', () => {
    const pool = new BufferPool();
    const buf = pool.acquire(1024);
    new Uint8Array(buf).fill(1);
    pool.release(buf);
    expect(new Uint8Array(buf)[0]).toBe(0xa5);
    expect(() => pool.release(buf)).toThrow(PoolHandleError);
  });

  it('frame arena warns on overflow and poisons on reset', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const arena = new FrameArena({ initialBytes: 64 });
    const off = arena.alloc32(32);
    arena.u32[off] = 5;
    expect(warn).toHaveBeenCalledOnce();
    arena.reset();
    expect(arena.u32[off]).toBe(0xdeadbeef);
    warn.mockRestore();
  });
});
