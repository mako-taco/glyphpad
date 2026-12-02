// SoA container spike: chunked line table at 10M lines, RangeSet chunk mapping at 1M ranges.
// Run: node --expose-gc --import tsx spikes/soa-containers/bench.ts
import { BufferPool, ChangeSet, ChunkedLineTable, EditorState, RangeCursor, RangeSetBuilder, SelectionBuilder, TextBuffer } from 'glyphpad';
import { fmt, gc, median, rng, time, writeJson } from '../lib/bench.js';

function externalMB(): number {
  gc();
  const m = process.memoryUsage();
  return (m.arrayBuffers + m.heapUsed) / 1048576;
}

const LINES = process.argv.includes('--quick') ? 1_000_000 : 10_000_000;
const out: Record<string, number> = { lines: LINES };

// --- Chunked line table ---------------------------------------------------------------------
{
  const m0 = externalMB();
  let table!: ChunkedLineTable;
  out.lineTableBuildMs = time(() => {
    table = new ChunkedLineTable(LINES, { bufferPool: new BufferPool() });
    table.defineColumn('widthCols', Uint32Array);
    table.defineColumn('tokState', Uint32Array);
    table.defineColumn('fold', Uint8Array);
  });
  out.lineTableMB = externalMB() - m0;
  out.lineTableBytesPerLine = (out.lineTableMB * 1048576) / LINES;
  out.lineTableBlocks = table.blockCount;

  const r = rng(11);
  out.insertLine1kMs = time(() => {
    for (let i = 0; i < 1000; i++) table.insertLines(Math.floor(r() * table.lineCount), 1);
  });
  out.deleteLine1kMs = time(() => {
    for (let i = 0; i < 1000; i++) table.deleteLines(Math.floor(r() * (table.lineCount - 1)), 1);
  });
  // A paste of 50k lines in the middle, then deleting them again.
  out.paste50kLinesMs = time(() => table.insertLines(LINES >> 1, 50_000));
  out.delete50kLinesMs = time(() => table.deleteLines(LINES >> 1, 50_000));
  // Lookups right after an edit pay for the lazy prefix rebuild; steady-state ones don't.
  table.insertLines(10, 1);
  out.firstLookupAfterEditMs = time(() => table.rowOfLine(LINES - 5));
  for (let i = 0; i < 100; i++) table.rows.set(Math.floor(r() * table.lineCount), 3);
  let sink = 0;
  out.rowOfLine100kMs = median(5, () => {
    for (let i = 0; i < 100_000; i++) sink += table.rowOfLine(Math.floor(r() * table.lineCount));
  });
  out.lineAtRow100kMs = median(5, () => {
    const rows = table.totalRows;
    for (let i = 0; i < 100_000; i++) sink += table.lineAtRow(Math.floor(r() * rows));
  });
  const w = table.defineColumn('lint.severity', Uint8Array);
  out.pluginColumnSet100kMs = median(5, () => {
    for (let i = 0; i < 100_000; i++) w.set(Math.floor(r() * table.lineCount), 2);
  });
  table.checkInvariants();
  if (sink === -1) console.log(sink);
}

// --- RangeSet ---------------------------------------------------------------------------------
{
  const N = 1_000_000;
  const docLen = N * 8;
  const b = new RangeSetBuilder();
  let set = b.finish();
  out.rangeSetBuild1MMs = time(() => {
    for (let i = 0; i < N; i++) b.add(i * 8, i * 8 + 5, i % 50);
    set = b.finish();
  });
  out.rangeSetChunks = set.chunkCount;
  const single = ChangeSet.of({ from: docLen >> 1, insert: 'x' }, docLen);
  out.rangeSetMapSingleEditMs = median(9, () => set.map(single));
  const mapped = set.map(single);
  let shared = 0;
  for (let i = 0; i < mapped.blocks.length; i++) if (mapped.blocks[i] === set.blocks[i]) shared++;
  out.rangeSetBlocks = set.blocks.length;
  out.rangeSetSharedBlocksAfterEdit = shared;
  const changes = [];
  for (let i = 0; i < 100; i++) changes.push({ from: Math.floor((docLen / 100) * i) + 3, insert: 'ab' });
  const multi = ChangeSet.of(changes, docLen);
  out.rangeSetMap100CursorEditMs = median(9, () => set.map(multi));
  const c = new RangeCursor();
  out.rangeCursorViewport60x200Us =
    median(51, () => {
      set.cursor(docLen >> 1, c);
      const end = (docLen >> 1) + 60 * 200;
      let n = 0;
      while (c.next() && c.from < end) n++;
      if (n < 0) console.log(n);
    }) * 1000;
}

// --- 10k cursors typing one character each: one transaction, one ChangeSet ---------------------
{
  const n = 10_000;
  const doc = TextBuffer.of('abcdefghi\n'.repeat(n));
  const b = new SelectionBuilder();
  for (let i = 0; i < n; i++) b.add(i * 10 + 3);
  const state = EditorState.create({ doc, selection: b.finish() });
  const specs: { from: number; insert: string }[] = [];
  for (let i = 0; i < n; i++) specs.push({ from: state.selection.head(i), insert: 'x' });
  out.tenKCursorTransactionMs = median(9, () => {
    const tr = state.update({ changes: specs, userEvent: 'input.type' });
    if (tr.state.selection.count !== n) throw new Error('cursor count changed');
  });
}

for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(32)} ${k.endsWith('Ms') ? fmt(v) : Number.isInteger(v) ? v.toLocaleString() : v.toFixed(2)}`);
writeJson('spikes/soa-containers/out/results.json', { node: process.version, ...out });
