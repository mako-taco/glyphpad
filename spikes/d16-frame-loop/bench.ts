// D16 spike: a skeleton frame loop over the M1 core, measuring per-stage CPU time and steady-state
// allocation. Stages follow plan §3.1; GPU stages are simulated (upload = copy of dirty ranges into a
// mirror array, draw = nothing). Run with: node --expose-gc --import tsx spikes/d16-frame-loop/bench.ts
import { PerformanceObserver } from 'node:perf_hooks';
import {
  ChunkedLineTable,
  EditorState,
  FrameArena,
  RangeCursor,
  RangeSet,
  RangeSetBuilder,
  StyleTable,
  type ChangeSet,
  type TextBuffer,
} from 'glyphpad';
import { fmt, gc, makeText, percentile, writeJson } from '../lib/bench.js';

const LINES = 1_000_000;
const VIEW_ROWS = 60;
const OVERSCAN = 10;
const MAX_COLS = 200;
const SLOTS = 256; // row cache slots (> ROWS); slot = line % SLOTS
const FRAMES = 600;
const WARMUP = 300;
const STAGES = ['0 sample', '1 drain', '2 view update', '3 layout', '4 build', '5 rasterize', '6 upload'] as const;
const NSTAGES = STAGES.length;
// Per-frame work counters (benchmark plan §4.6): one preallocated Float64Array, incremented in place.
const COUNTERS = ['dirtyRows', 'rowsLaidOut', 'instances', 'glyphsRasterized', 'transactionsCoalesced', 'uploadBytes'] as const;
const C_DIRTY = 0;
const C_LAID_OUT = 1;
const C_INSTANCES = 2;
const C_GLYPHS = 3;
const C_TXNS = 4;
const C_UPLOAD = 5;
const NCOUNTERS = COUNTERS.length;
const counters = new Float64Array(NCOUNTERS);
const counterTotals = new Float64Array(NCOUNTERS);

// ---- document and decorations -----------------------------------------------------------------
const styles = new StyleTable();
const KW = styles.intern({ color: '#c678dd', fontWeight: 'bold' });
const STR = styles.intern({ color: '#98c379' });
const NUM = styles.intern({ color: '#d19a66' });

function buildTokens(doc: TextBuffer): RangeSet {
  // Three tokens per line at fixed offsets: enough density to exercise the cursor and mapping.
  const b = new RangeSetBuilder();
  for (let l = 0; l < doc.lineCount; l++) {
    const s = doc.lineStart(l);
    const len = doc.lineLength(l);
    if (len >= 4) b.add(s, s + 4, KW);
    if (len >= 20) b.add(s + 10, s + 16, STR);
    if (len >= 40) b.add(s + 30, s + 33, NUM);
  }
  return b.finish();
}

// makeText averages ~62 chars per line.
let state = EditorState.create({ doc: makeText(LINES * 62, 7) });
let tokens = buildTokens(state.doc);
const lineTable = new ChunkedLineTable(state.doc.lineCount);
const foldCol = lineTable.defineColumn('fold', Uint8Array, 0);

// ---- persistent row cache (layout output) -----------------------------------------------------
const slotLine = new Int32Array(SLOTS).fill(-1);
const slotLen = new Uint16Array(SLOTS);
const slotCells = new Uint16Array(SLOTS * MAX_COLS); // UTF-16 code units, tabs expanded
const slotDirty = new Uint8Array(SLOTS);
const slotBuilt = new Uint8Array(SLOTS); // instances in the staging stream match the layout
const slotInstLen = new Uint16Array(SLOTS); // instances last written for the slot
const slotUpload = new Uint16Array(SLOTS); // instances to upload this frame (0 = clean)

// ---- glyph "atlas": code unit -> glyph id, assigned on first sight in stage 5 -----------------
const glyphOf = new Int32Array(65536).fill(-1);
let glyphCount = 0;
const pendingGlyphs = new Uint16Array(65536);
let pendingCount = 0;

// ---- instance streams: 4 u32 per glyph (col, line, glyph, fg) ---------------------------------
// Indexed by row slot (plan §7.2/§7.3): each slot owns MAX_COLS instances at a fixed offset, so an
// edit or scroll re-uploads only the slots that changed. Screen position comes from the row-offset
// table at draw time, not from the stream.
const INST = 4;
const staging = new Uint32Array(SLOTS * MAX_COLS * INST);
const gpu = new Uint32Array(staging.length);

const arena = new FrameArena({ initialBytes: 64 * 1024 });
const cursor = new RangeCursor();

// ---- stage 3 helpers (module-level so the hot loop allocates nothing) --------------------------
let layoutSlotBase = 0;
let layoutCol = 0;
function layoutVisit(chunk: string, start: number, end: number): void {
  let col = layoutCol;
  const base = layoutSlotBase;
  for (let i = start; i < end && col < MAX_COLS; i++) {
    const c = chunk.charCodeAt(i);
    if (c === 9) {
      const stop = (col + 4) & ~3;
      while (col < stop && col < MAX_COLS) slotCells[base + col++] = 32;
    } else {
      slotCells[base + col++] = c;
    }
  }
  layoutCol = col;
}

function layoutRow(doc: TextBuffer, line: number): void {
  const slot = line % SLOTS;
  layoutSlotBase = slot * MAX_COLS;
  layoutCol = 0;
  doc.forEachChunk(doc.lineStart(line), doc.lineEnd(line), layoutVisit);
  slotLen[slot] = layoutCol;
  slotLine[slot] = line;
  slotDirty[slot] = 0;
  slotBuilt[slot] = 0;
}

// ---- the frame ---------------------------------------------------------------------------------
const stageTimes = new Float64Array(FRAMES * NSTAGES);
const frameTimes = new Float64Array(FRAMES);
let topLine = 0;
let pendingScrollRows = 0;
let pendingChanges: ChangeSet | null = null;
let pendingDocBefore: TextBuffer | null = null;
let pendingTxns = 0;

let recT = 0;
let recF = 0;
const TIMED = process.env.NO_STAGE_TIMERS !== '1';
function rec(stage: number): void {
  if (!TIMED) return;
  const now = performance.now();
  stageTimes[recF * NSTAGES + stage] = now - recT;
  recT = now;
}

function frame(f: number): void {
  const t0 = TIMED ? performance.now() : 0;
  recT = t0;
  recF = f;
  counters.fill(0);
  // 0 sample: apply accumulated scroll.
  topLine = Math.min(Math.max(0, topLine + pendingScrollRows), state.doc.lineCount - VIEW_ROWS);
  pendingScrollRows = 0;
  rec(0);
  // 1 drain: take coalesced changes.
  const changes = pendingChanges;
  const docBefore = pendingDocBefore;
  pendingChanges = null;
  pendingDocBefore = null;
  counters[C_TXNS] = pendingTxns;
  pendingTxns = 0;
  rec(1);
  // 2 view update: map per-line tables and decorations; mark dirty rows.
  if (changes && docBefore) {
    lineTable.applyChanges(changes, docBefore);
    tokens = tokens.map(changes);
    markDoc = state.doc;
    changes.iterChanges(markDirty);
    if (state.doc.lineCount !== docBefore.lineCount) slotLine.fill(-1);
  }
  rec(2);
  // 3 layout: dirty and newly exposed rows.
  const doc = state.doc;
  const first = Math.max(0, topLine - OVERSCAN);
  const last = Math.min(doc.lineCount, topLine + VIEW_ROWS + OVERSCAN);
  for (let l = first; l < last; l++) {
    const slot = l % SLOTS;
    if (slotLine[slot] !== l || slotDirty[slot]) {
      layoutRow(doc, l);
      counters[C_LAID_OUT] = counters[C_LAID_OUT]! + 1;
    }
  }
  rec(3);
  // 4 build: rows whose layout changed get per-cell styles from the token cursor and fresh
  // instances in their slot.
  arena.reset();
  const fgOff = arena.alloc32(MAX_COLS);
  const fgView = arena.u32;
  const fgTable = styles.fg;
  for (let l = first; l < last; l++) {
    const slot = l % SLOTS;
    if (slotBuilt[slot]) continue;
    const len = slotLen[slot]!;
    const ls = doc.lineStart(l);
    fgView.fill(0xffffffff, fgOff, fgOff + len);
    cursor.reset(tokens, ls);
    while (cursor.next() && cursor.from < ls + len) {
      const a = cursor.from > ls ? cursor.from - ls : 0;
      const b = cursor.to - ls < len ? cursor.to - ls : len;
      const fg = fgTable[cursor.valueId]!;
      for (let c = a; c < b; c++) fgView[fgOff + c] = fg;
    }
    const base = slot * MAX_COLS;
    let o = base * INST;
    let n = 0;
    for (let c = 0; c < len; c++) {
      const code = slotCells[base + c]!;
      if (code === 32) continue;
      let g = glyphOf[code]!;
      if (g < 0) {
        // Reserve the atlas slot now; stage 5 rasterizes it (visible rows first, capped).
        g = glyphOf[code] = ++glyphCount;
        pendingGlyphs[pendingCount++] = code;
      }
      staging[o] = c;
      staging[o + 1] = l;
      staging[o + 2] = g;
      staging[o + 3] = fgView[fgOff + c]!;
      o += INST;
      n++;
    }
    const prev = slotInstLen[slot]!;
    if (prev > n) staging.fill(0, o, (base + prev) * INST);
    slotInstLen[slot] = n;
    slotUpload[slot] = prev > n ? prev : n;
    slotBuilt[slot] = 1;
    counters[C_INSTANCES] = counters[C_INSTANCES]! + n;
  }
  rec(4);
  // 5 rasterize: up to 64 queued glyphs per frame; the rest spill to the next frame.
  for (let i = 0; i < 64 && pendingCount > 0; i++) {
    pendingCount--;
    counters[C_GLYPHS] = counters[C_GLYPHS]! + 1;
  }
  rec(5);
  // 6 upload: one bufferSubData per dirty slot (simulated as a copy into the GPU mirror).
  for (let l = first; l < last; l++) {
    const slot = l % SLOTS;
    const n = slotUpload[slot]!;
    if (n === 0) continue;
    const start = slot * MAX_COLS * INST;
    const end = start + n * INST;
    for (let i = start; i < end; i++) gpu[i] = staging[i]!;
    counters[C_UPLOAD] = counters[C_UPLOAD]! + n * INST * 4;
    slotUpload[slot] = 0;
  }
  rec(6);
  if (TIMED) frameTimes[f] = performance.now() - t0;
  for (let i = 0; i < NCOUNTERS; i++) counterTotals[i] = counterTotals[i]! + counters[i]!;
}

let markDoc: TextBuffer | null = null;
function markDirty(_fromA: number, _toA: number, fromB: number, toB: number): void {
  const d = markDoc!;
  const a = d.lineNumberAt(fromB);
  const b = d.lineNumberAt(toB);
  for (let l = a; l <= b; l++) {
    counters[C_DIRTY] = counters[C_DIRTY]! + 1;
    if (slotLine[l % SLOTS] === l) slotDirty[l % SLOTS] = 1;
  }
}

// ---- scenarios -----------------------------------------------------------------------------------
type Input = (f: number) => void;
const results: Record<string, unknown> = { lines: state.doc.lineCount, tokenRanges: tokens.size, viewRows: VIEW_ROWS };

function run(name: string, input: Input, everyFrameIdle = false): void {
  stageTimes.fill(0);
  frameTimes.fill(0);
  let gcs = 0;
  let gcMs = 0;
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      gcs++;
      gcMs += e.duration;
    }
  });
  for (let f = 0; f < WARMUP; f++) {
    input(f);
    if (!everyFrameIdle) frame(f % FRAMES);
  }
  counterTotals.fill(0);
  gc();
  const heap0 = process.memoryUsage().heapUsed;
  const ab0 = process.memoryUsage().arrayBuffers;
  obs.observe({ entryTypes: ['gc'] });
  let framesRun = 0;
  for (let f = 0; f < FRAMES; f++) {
    input(f);
    // Idle: nothing pending, so the scheduler does not run a frame at all.
    if (everyFrameIdle && pendingScrollRows === 0 && pendingChanges === null) continue;
    frame(f);
    framesRun++;
  }
  const heap1 = process.memoryUsage().heapUsed;
  const ab1 = process.memoryUsage().arrayBuffers;
  obs.disconnect();
  const perStage: Record<string, { p50: number; p95: number; max: number }> = {};
  for (let s = 0; s < NSTAGES; s++) {
    const xs = new Float64Array(FRAMES);
    for (let f = 0; f < FRAMES; f++) xs[f] = stageTimes[f * NSTAGES + s]!;
    perStage[STAGES[s]!] = { p50: percentile(xs, 50), p95: percentile(xs, 95), max: percentile(xs, 100) };
  }
  const r = {
    framesRun,
    frame: { p50: percentile(frameTimes, 50), p95: percentile(frameTimes, 95), max: percentile(frameTimes, 100) },
    perStage,
    countersPerFrame: Object.fromEntries(COUNTERS.map((c, i) => [c, framesRun ? Math.round((counterTotals[i]! / framesRun) * 10) / 10 : 0])),
    heapGrowthKB: Math.round((heap1 - heap0) / 1024),
    heapGrowthPerFrameB: framesRun ? Math.round((heap1 - heap0) / framesRun) : 0,
    arrayBufferGrowthKB: Math.round((ab1 - ab0) / 1024),
    gcCount: gcs,
    gcMs: Math.round(gcMs * 100) / 100,
  };
  results[name] = r;
  console.log(`\n${name}: ${framesRun} frames, frame p50 ${fmt(r.frame.p50)} p95 ${fmt(r.frame.p95)} max ${fmt(r.frame.max)}`);
  for (const [k, v] of Object.entries(perStage)) console.log(`  ${k.padEnd(16)} p50 ${fmt(v.p50).padStart(10)}  p95 ${fmt(v.p95).padStart(10)}  max ${fmt(v.max).padStart(10)}`);
  console.log(`  per frame: ${COUNTERS.map((c) => `${c} ${r.countersPerFrame[c] ?? 0}`).join(', ')}`);
  console.log(`  heap growth ${r.heapGrowthKB} KB (${r.heapGrowthPerFrameB} B/frame), ArrayBuffers ${r.arrayBufferGrowthKB} KB, GCs ${gcs} (${r.gcMs} ms)`);
}

topLine = 500_000;
// JIT warm-up pass so code-object allocation doesn't land in the first measured scenario.
for (let f = 0; f < 3000; f++) {
  pendingScrollRows = f < 1000 ? 3 : f < 2000 ? -3 : SLOTS + VIEW_ROWS;
  if (topLine > state.doc.lineCount - 4 * SLOTS) topLine = 1000;
  frame(f % FRAMES);
}
topLine = 500_000;
// Steady state with nothing to do: the frame loop must not run.
run('idle', () => {}, true);
// Redraw-only frames (e.g. cursor blink): everything cached, no input.
run('redraw', () => {});
// Smooth scroll: ~3 rows per frame (about 3600 px/s at 20 px lines and 60 Hz).
let dir = 1;
run('scroll', (f) => {
  if (f % 200 === 0) dir = -dir;
  pendingScrollRows = 3 * dir;
});
// Page jump: every visible row is new each frame (worst case for layout).
run('pageJump', () => {
  pendingScrollRows = topLine > state.doc.lineCount - 4 * SLOTS ? -topLine + 1000 : SLOTS + VIEW_ROWS;
});
// Typing: one character per frame at a cursor in the middle of the viewport.
const typeLine = topLine + 30;
let keystrokeHeap = 0;
run('typing', () => {
  const pos = state.doc.lineEnd(typeLine);
  const before = state.doc;
  const tr = state.update({ changes: { from: pos, insert: 'a' }, userEvent: 'input.type' });
  state = tr.state;
  pendingChanges = pendingChanges ? pendingChanges.compose(tr.changes) : tr.changes;
  pendingDocBefore = pendingDocBefore ?? before;
  pendingTxns++;
});

// Per-keystroke allocation (transaction + state + piece-tree path copy + RangeSet map), measured
// without frames: average heap growth over 2000 keystrokes between forced GCs.
{
  gc();
  const h0 = process.memoryUsage().heapUsed;
  let s = state;
  let tk = tokens;
  const keep: EditorState[] = [];
  for (let i = 0; i < 2000; i++) {
    const tr = s.update({ changes: { from: s.doc.lineEnd(typeLine), insert: 'a' }, userEvent: 'input.type' });
    tk = tk.map(tr.changes);
    s = tr.state;
    if (i === 1999) keep.push(s);
  }
  const h1 = process.memoryUsage().heapUsed;
  keystrokeHeap = Math.round((h1 - h0) / 2000);
  results.keystrokeAllocBytes = keystrokeHeap;
  console.log(`\nper-keystroke allocation (no GC between, includes garbage): ~${keystrokeHeap} B (keep ${keep.length}, tokens ${tk.size})`);
}

results.glyphs = glyphCount;
results.foldColumnBytes = foldCol.dropped ? 0 : lineTable.lineCount;
writeJson(new URL('./out/results.json', import.meta.url).pathname, results);
