// D1 spike: piece tree (glyphpad TextBuffer) vs rope (CodeMirror 6 `Text`).
// Run: node --expose-gc --import tsx spikes/d1-text-buffer/bench.ts
import { Text } from '@codemirror/state';
import { TextBuffer } from 'glyphpad';
import { fmt, heapMB, makeText, median, rng, time, writeJson } from '../lib/bench.js';

interface Adapter {
  name: string;
  load(text: string): unknown;
  length(doc: unknown): number;
  lines(doc: unknown): number;
  replace(doc: unknown, from: number, to: number, text: string): unknown;
  lineStart(doc: unknown, n: number): number;
  lineNumberAt(doc: unknown, pos: number): number;
  slice(doc: unknown, from: number, to: number): string;
}

const pieceTree: Adapter = {
  name: 'piece tree',
  load: (t) => TextBuffer.of(t),
  length: (d) => (d as TextBuffer).length,
  lines: (d) => (d as TextBuffer).lineCount,
  replace: (d, f, t, s) => (d as TextBuffer).replace(f, t, s),
  lineStart: (d, n) => (d as TextBuffer).lineStart(n),
  lineNumberAt: (d, p) => (d as TextBuffer).lineNumberAt(p),
  slice: (d, f, t) => (d as TextBuffer).sliceString(f, t),
};

const rope: Adapter = {
  name: 'rope (CM6 Text)',
  load: (t) => Text.of(t.split('\n')),
  length: (d) => (d as Text).length,
  lines: (d) => (d as Text).lines,
  replace: (d, f, t, s) => (d as Text).replace(f, t, Text.of(s.split('\n'))),
  // CM6 lines are 1-based.
  lineStart: (d, n) => (d as Text).line(n + 1).from,
  lineNumberAt: (d, p) => (d as Text).lineAt(p).number - 1,
  slice: (d, f, t) => (d as Text).sliceString(f, t),
};

function run(a: Adapter, sizeMB: number) {
  const text = makeText(sizeMB * 1024 * 1024, 7);
  const h0 = heapMB();
  let doc: unknown;
  const load = time(() => {
    doc = a.load(text);
  });
  const heap = heapMB() - h0;
  const len = a.length(doc);
  const lines = a.lines(doc);

  // 10k random single-character edits (insert or delete), each producing a new persistent version.
  const r = rng(3);
  let d = doc;
  const randomEdits = time(() => {
    for (let i = 0; i < 10_000; i++) {
      const p = Math.floor(r() * (a.length(d) - 1));
      d = r() < 0.7 ? a.replace(d, p, p, 'x') : a.replace(d, p, p + 1, '');
    }
  });

  // Typing 10k characters at one spot (with newlines every 40), the common case.
  let t = doc;
  let pos = Math.floor(len / 2);
  const typing = time(() => {
    for (let i = 0; i < 10_000; i++) {
      const ch = i % 40 === 39 ? '\n' : 'a';
      t = a.replace(t, pos, pos, ch);
      pos++;
    }
  });

  // Line lookups on the edited document.
  const r2 = rng(5);
  const nLines = a.lines(d);
  const nLen = a.length(d);
  let sink = 0;
  const lineStart = median(5, () => {
    for (let i = 0; i < 100_000; i++) sink += a.lineStart(d, Math.floor(r2() * nLines));
  });
  const lineNumberAt = median(5, () => {
    for (let i = 0; i < 100_000; i++) sink += a.lineNumberAt(d, Math.floor(r2() * nLen));
  });
  // Viewport read: 60 lines of text.
  const viewport = median(9, () => {
    const first = Math.floor(r2() * (nLines - 60));
    sink += a.slice(d, a.lineStart(d, first), a.lineStart(d, first + 60)).length;
  });
  const heapAfterEdits = heapMB() - h0;
  if (sink === -1) console.log(sink);
  return {
    impl: a.name,
    sizeMB,
    lines,
    loadMs: load,
    heapMB: heap,
    heapAfterEditsMB: heapAfterEdits,
    randomEdit10kMs: randomEdits,
    perRandomEditUs: (randomEdits / 10_000) * 1000,
    typing10kMs: typing,
    perKeystrokeUs: (typing / 10_000) * 1000,
    lineStart100kMs: lineStart,
    lineNumberAt100kMs: lineNumberAt,
    viewport60LinesMs: viewport,
  };
}

const sizes = process.argv.includes('--quick') ? [10] : [10, 100];
const results = [];
for (const sizeMB of sizes) {
  for (const a of [pieceTree, rope]) {
    const res = run(a, sizeMB);
    results.push(res);
    console.log(
      `${res.impl.padEnd(16)} ${String(sizeMB).padStart(3)} MB ${res.lines.toLocaleString().padStart(10)} lines | load ${fmt(res.loadMs)}, heap ${res.heapMB.toFixed(0)} MB` +
        ` | random edit ${res.perRandomEditUs.toFixed(2)} µs | keystroke ${res.perKeystrokeUs.toFixed(2)} µs | lineStart×100k ${fmt(res.lineStart100kMs)}` +
        ` | lineNumberAt×100k ${fmt(res.lineNumberAt100kMs)} | 60-line read ${fmt(res.viewport60LinesMs)} | heap after edits ${res.heapAfterEditsMB.toFixed(0)} MB`,
    );
  }
}
writeJson('spikes/d1-text-buffer/out/results.json', { node: process.version, results });
