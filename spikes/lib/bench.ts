import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Deterministic PRNG (mulberry32) so runs are comparable. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gc(): void {
  (globalThis as { gc?: () => void }).gc?.();
}

export function heapMB(): number {
  gc();
  return process.memoryUsage().heapUsed / 1048576;
}

/** Runs fn and returns elapsed milliseconds. */
export function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

/** Median of `runs` timings of fn. */
export function median(runs: number, fn: () => void): number {
  const xs: number[] = [];
  for (let i = 0; i < runs; i++) xs.push(time(fn));
  xs.sort((a, b) => a - b);
  return xs[xs.length >> 1]!;
}

export function percentile(xs: ArrayLike<number>, p: number): number {
  const s = Array.from(xs).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

/** Synthetic source-like text: lines of 0..120 chars. */
export function makeText(bytes: number, seed = 1): string {
  const r = rng(seed);
  const words = ['const', 'let', 'function', 'return', 'if', 'else', '=>', '{', '}', '(x)', 'value', 'item.id', '42', '"str"', ';', '//', 'await'];
  const parts: string[] = [];
  let n = 0;
  while (n < bytes) {
    let line = '  '.repeat(Math.floor(r() * 4));
    const target = Math.floor(r() * 120);
    while (line.length < target) line += words[Math.floor(r() * words.length)] + ' ';
    parts.push(line);
    n += line.length + 1;
  }
  return parts.join('\n');
}

export function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
}

export const fmt = (ms: number) => (ms < 0.01 ? `${(ms * 1000).toFixed(2)} µs` : ms < 10 ? `${ms.toFixed(3)} ms` : `${ms.toFixed(1)} ms`);
