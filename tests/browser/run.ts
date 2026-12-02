// M2 browser tests on WebGL2 (SwiftShader in CI): screenshot goldens, zero allocation while
// scrolling, GL-spy upload assertions, context loss, shared-Device isolation and long lines. They run
// the benchmark bundle in lockstep mode (benchmark plan §4.3, §4.6), so frame boundaries are
// deterministic. Timing runs (`--timing`) report view.stats percentiles and are never gated.
//
// Usage: pnpm test:browser [-- --update] [-- --timing] [-- --only=<name>]
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';

const UPDATE = process.argv.includes('--update');
const TIMING = process.argv.includes('--timing');
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
const here = fileURLToPath(new URL('.', import.meta.url));
const root = normalize(join(here, '../..'));
const goldenDir = join(here, 'goldens');
const outDir = join(here, 'out');
mkdirSync(outDir, { recursive: true });
// Goldens are pinned to Playwright's bundled Chromium (the CI browser); other builds antialias
// glyphs differently. Install it with `pnpm exec playwright install chromium`.

// --- Static server (fonts and modules need an http origin) ------------------------------------------
const MIME: Record<string, string> = { '.js': 'text/javascript', '.html': 'text/html', '.woff2': 'font/woff2', '.map': 'application/json' };
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  const path = normalize(join(root, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
  if (!path.startsWith(root) || !existsSync(path) || statSync(path).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'application/octet-stream' });
  createReadStream(path).pipe(res);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
writeFileSync(join(outDir, 'index.html'), '<!doctype html><html><body style="margin:0"></body></html>');

const browser: Browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--font-render-hinting=none', `--js-flags=--allow-natives-syntax ${process.env.JSFLAGS ?? ''}`],
});

interface Ctx {
  page: Page;
  context: BrowserContext;
  errors: string[];
}

async function open(dpr = 1, width = 1000, height = 700): Promise<Ctx> {
  const context = await browser.newContext({ deviceScaleFactor: dpr, viewport: { width, height } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.goto(`${origin}/tests/browser/out/index.html`);
  await page.addScriptTag({ url: '/tests/browser/harness.js', type: 'module' });
  await page.waitForFunction(() => (window as any).tReady !== undefined);
  await page.evaluate(() => (window as any).tReady);
  return { page, context, errors };
}

const t = (ctx: Ctx, fn: string, ...args: unknown[]): Promise<any> =>
  ctx.page.evaluate(([f, a]) => (window as any).t[f as string](...(a as unknown[])), [fn, args] as const);

async function shot(ctx: Ctx, view: number): Promise<string> {
  const png = await ctx.page.locator(`#v${view}`).screenshot();
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** Compares a screenshot with its golden (writes it with --update or when missing). */
async function golden(ctx: Ctx, name: string, png: string, maxPctOver32 = 0.5): Promise<string | null> {
  const file = join(goldenDir, `${name}.png`);
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(png.split(',')[1]!, 'base64'));
  if (UPDATE || !existsSync(file)) {
    mkdirSync(goldenDir, { recursive: true });
    writeFileSync(file, Buffer.from(png.split(',')[1]!, 'base64'));
    console.log(`    wrote golden ${name}.png`);
    return null;
  }
  const want = `data:image/png;base64,${readFileSync(file).toString('base64')}`;
  const d = await t(ctx, 'diff', want, png);
  if (d.sizeMismatch) return `${name}: size differs from golden`;
  if (d.pctOver32 > maxPctOver32) return `${name}: ${d.pctOver32.toFixed(2)}% of pixels differ by >32 from golden (mean ${d.meanAbs.toFixed(2)})`;
  return null;
}

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const SAMPLE = [
  'function fib(n) {',
  '\tif (n < 2) return n; // base case',
  '\treturn fib(n - 1) + fib(n - 2);',
  '}',
  '',
  'const caf\u00e9 = "cafe\u0301"; // precomposed vs combining',
  'let ctl = "a\u0007b"; /* placeholder cell */',
  '0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz',
  '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
].join('\n');

function lines(n: number, width = 60): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(`${String(i).padStart(7, '0')} ${'abcdefghij klmnop qrstuv wxyz ;{}()[]'.repeat(4).slice(0, width)}`);
  return out.join('\n');
}

/**
 * Synthetic macOS trackpad streams at 250 events/s, [t ms, deltaX, deltaY] in CSS px: a slow
 * scroll of 0.5–4 px fractional deltas with cross-axis jitter, and a flick (swipe, then a momentum
 * tail decaying from ~60 px per event) with deltas on the 0.5 px grid of a Retina display.
 */
function trackpadStreams(): Record<string, [number, number, number][]> {
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const fine: [number, number, number][] = [];
  for (let ms = 0; ms < 1500; ms += 4) fine.push([ms, (rnd() - 0.5) * 0.3, 0.5 + 3.5 * Math.abs(Math.sin(ms / 300)) + rnd() * 0.37]);
  const flick: [number, number, number][] = [];
  let time = 0;
  for (; time < 200; time += 4) flick.push([time, 0, Math.round((1 + time / 6) * 2) / 2]);
  for (let d = 60; d >= 0.5; d *= 0.985, time += 4) flick.push([time, 0, Math.round(d * 2) / 2]);
  return { fine, flick };
}

// --- Tests ------------------------------------------------------------------------------------------

const tests: Record<string, () => Promise<void>> = {
  async goldens() {
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220 });
      const info = await t(ctx, 'info', v);
      check(info.monospace, 'pinned font measured as not monospace');
      const png = await shot(ctx, v);
      const ink = await t(ctx, 'ink', png);
      check(ink > 0.02 && ink < 0.4, `implausible ink coverage ${ink}`);
      const err = await golden(ctx, `sample-dpr${dpr}`, png);
      check(!err, err);
      // Dark theme, scrolled by a fractional line.
      const d = await t(ctx, 'create', { doc: lines(200), width: 560, height: 220, top: 240, theme: { background: '#1e1e1e', foreground: '#d4d4d4' } });
      await t(ctx, 'scrollTo', d, 1000.5, 17);
      const err2 = await golden(ctx, `dark-scrolled-dpr${dpr}`, await shot(ctx, d));
      check(!err2, err2);
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async glSpyUploads() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: lines(5000), width: 600, height: 400 });
    const { lineH, dpr } = await t(ctx, 'info', v);
    await t(ctx, 'scrollTo', v, 100 * (lineH / dpr));
    // A sub-line scroll changes uniforms only.
    await t(ctx, 'resetSpies');
    check(await t(ctx, 'wheel', v, 0, 3), 'wheel not handled');
    const frac = await t(ctx, 'spy', v);
    const fc = await t(ctx, 'counters', v);
    // Instance streams, row texels and the atlas stay untouched; only the scrollbar thumb rect moves.
    const [cell, glyph, fg, rowTex, rects, atlasTex, table] = fc;
    check(cell + glyph + fg + rowTex + atlasTex + table === 0, `sub-line scroll uploaded ${fc.slice(0, 7).join(',')}`);
    check(rects <= 40, `sub-line scroll uploaded ${rects} B of rects`);
    for (const u of ['bufferData', 'texSubImage2D', 'texSubImage3D', 'texImage2D', 'texImage3D']) check(!frac.calls[u], `sub-line scroll called ${u}`);
    check((frac.calls.bufferSubData ?? 0) <= 1, `sub-line scroll called bufferSubData ${frac.calls.bufferSubData}×`);
    check(frac.calls.uniform2i || frac.calls.uniform2f || frac.calls.uniform1f, 'fractional scroll set no uniforms');
    check(frac.calls.drawArraysInstanced >= 1, 'fractional scroll drew nothing');
    // Scrolling by exactly one line lays out and uploads only the row that enters.
    await t(ctx, 'resetSpies');
    await t(ctx, 'wheel', v, 0, lineH / dpr);
    const one = await t(ctx, 'spy', v);
    const counters = await t(ctx, 'counters', v);
    const rowsLaidOut = counters[11];
    check(rowsLaidOut <= 1, `one-line scroll laid out ${rowsLaidOut} rows`);
    check(!one.calls.bufferData && !one.calls.texImage2D, 'one-line scroll reallocated GPU storage');
    // One row: at most ~70 instances × 3 streams × 4 B, plus its row texel and scrollbar rects.
    check(one.uploadBytes <= 2048, `one-line scroll uploaded ${one.uploadBytes} B (counters ${counters.slice(0, 7).join(',')})`);
    console.log(`    one-line scroll: ${one.uploadBytes} B uploaded, ${rowsLaidOut} row laid out; calls ${JSON.stringify(one.calls)}`);
    // Idle: no frames at all.
    await t(ctx, 'resetSpies');
    const before = (await t(ctx, 'info', v)).frames;
    await t(ctx, 'step', 30);
    check((await t(ctx, 'info', v)).frames === before, 'frames ran while idle');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async zeroAllocScroll() {
    const ctx = await open(1);
    // Stage timing off for the whole run: each clock read boxes a 16 B heap number outside TurboFan
    // code (frame/clock.ts), and switching it off midway would deoptimize the frame code.
    await t(ctx, 'setClock', false);
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, spy: false });
    const cdp: CDPSession = await ctx.context.newCDPSession(ctx.page);
    // Warm up: the same pattern, so slabs, atlas pages and optimized code exist before measuring.
    await t(ctx, 'scrollLoop', v, 1500, 37);
    // Then everything the frame reaches is compiled with TurboFan, and the same pattern runs again:
    // V8 otherwise reaches its top tier for once-per-frame functions after thousands of frames,
    // at a different point in every run.
    const optimized = await t(ctx, 'optimizeAll', v);
    await t(ctx, 'scrollLoop', v, 300, 37);
    console.log(`    ${optimized} functions compiled with TurboFan before measuring`);
    await cdp.send('HeapProfiler.enable');
    const bundle = '/packages/core/dist/index.bench.js';
    const src = readFileSync(join(root, bundle), 'utf8').split('\n');
    // TestClock.step stands in for the browser calling the rAF callback with a time argument.
    const EXEMPT = new Set(['step']);
    // One 16 B heap number per frame is 9.6 KB per window, in every window. V8 itself allocates a
    // little at interrupt checks (lazy feedback vectors, finalizing concurrently compiled code),
    // which lands in whichever bundle function is running: a few one-off samples, under 1 KB.
    const BUDGET = 1024;
    let best = Infinity;
    for (let w = 0; w < 3; w++) {
      await cdp.send('HeapProfiler.collectGarbage');
      await cdp.send('HeapProfiler.startSampling', { samplingInterval: 64, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
      await t(ctx, 'scrollLoop', v, 600, 37);
      const { profile } = (await cdp.send('HeapProfiler.stopSampling')) as { profile: { head: SamplingNode } };
      const byFn = new Map<string, number>();
      const exempt = new Map<string, number>();
      let total = 0;
      const walk = (n: SamplingNode, owner: string | null, ownerFn: string): void => {
        const cf = n.callFrame;
        const inBundle = cf.url.endsWith(bundle);
        const own = cf.url ? (inBundle ? `${cf.functionName || '(anonymous)'}:${cf.lineNumber + 1}` : null) : owner;
        const fn = cf.url ? (inBundle ? cf.functionName : '') : ownerFn;
        if (n.selfSize > 0 && own) {
          if (EXEMPT.has(fn)) exempt.set(fn, (exempt.get(fn) ?? 0) + n.selfSize);
          else {
            total += n.selfSize;
            byFn.set(own, (byFn.get(own) ?? 0) + n.selfSize);
          }
        }
        for (const c of n.children) walk(c, own, fn);
      };
      walk(profile.head, null, '');
      console.log(`    window ${w + 1}, 600 scroll frames: ${total} B sampled in the bundle; exempt ${JSON.stringify(Object.fromEntries(exempt))}`);
      for (const [f, b] of [...byFn].sort((x, y) => y[1] - x[1]).slice(0, 16)) {
        console.log(`      ${b} B ${f}: ${src[Number(f.split(':').pop()) - 1]?.trim().slice(0, 120)}`);
      }
      best = Math.min(best, total);
      if (total === 0) break;
    }
    await t(ctx, 'setClock', true);
    check(best < BUDGET, `scrolling allocated ${best} B in the bundle in the best window`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async contextLoss() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220 });
    const before = await shot(ctx, v);
    await t(ctx, 'loseContext', v);
    await ctx.page.waitForFunction(() => (window as any).t.contextLost(0));
    await t(ctx, 'wheel', v, 0, 10, 0, 5); // frames while lost must not throw
    await t(ctx, 'scrollTo', v, 0, 0);
    await t(ctx, 'restoreContext', v);
    await ctx.page.waitForFunction(() => !(window as any).t.contextLost(0));
    await ctx.page.waitForTimeout(50);
    await t(ctx, 'settle');
    const after = await shot(ctx, v);
    const d = await t(ctx, 'diff', before, after);
    writeFileSync(join(outDir, 'context-before.png'), Buffer.from(before.split(',')[1]!, 'base64'));
    writeFileSync(join(outDir, 'context-after.png'), Buffer.from(after.split(',')[1]!, 'base64'));
    check(d.pctOver32 < 0.5, `render after restore differs: ${JSON.stringify(d)}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async sharedDevice() {
    const ctx = await open(1);
    const docA = lines(300);
    const docB = SAMPLE;
    const a = await t(ctx, 'create', { doc: docA, width: 480, height: 200, shared: true });
    const b = await t(ctx, 'create', { doc: docB, width: 480, height: 200, top: 220, shared: true, theme: { background: '#1e1e1e', foreground: '#d4d4d4' } });
    const pa = await t(ctx, 'create', { doc: docA, width: 480, height: 200, top: 440 });
    const pb = await t(ctx, 'create', { doc: docB, width: 480, height: 200, left: 500, theme: { background: '#1e1e1e', foreground: '#d4d4d4' } });
    const sa = await shot(ctx, a);
    const sb = await shot(ctx, b);
    check((await t(ctx, 'diff', sa, await shot(ctx, pa))).pctOver32 < 0.5, 'shared editor A differs from the private render');
    check((await t(ctx, 'diff', sb, await shot(ctx, pb))).pctOver32 < 0.5, 'shared editor B differs from the private render');
    // Scrolling and editing A leaves B's pixels alone.
    await t(ctx, 'scrollTo', a, 333.25, 0);
    await t(ctx, 'edit', a, 0, 0, 'XXXX ');
    const sb2 = await shot(ctx, b);
    check((await t(ctx, 'diff', sb, sb2)).meanAbs === 0, 'editor B changed when A scrolled');
    const spy = await t(ctx, 'spy', a);
    console.log(`    shared device live objects ${JSON.stringify(spy.live)}`);
    await t(ctx, 'destroy', a);
    await t(ctx, 'settle');
    check((await t(ctx, 'diff', sb, await shot(ctx, b))).meanAbs === 0, 'editor B changed when A was destroyed');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async trackpadScroll() {
    // macOS trackpads send hundreds of small, fractional pixel-mode wheel events per second, then a
    // momentum tail, on a DPR 2 canvas. They must scroll 1:1 in the frame they arrive, with the
    // default (smooth) wheel options, whether coalesced per frame (Chrome) or not (Safari).
    const ctx = await open(2, 1000, 700);
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, smooth: true });
    const { lineH, dpr } = await t(ctx, 'info', v);
    const linePx = lineH / dpr;
    const failures: string[] = [];
    const soft = (cond: unknown, msg: string): void => void (cond || failures.push(msg));
    for (const [name, events] of Object.entries(trackpadStreams())) {
      for (const coalesce of [true, false]) {
        for (const frameMs of [1000 / 60, 1000 / 120]) {
          await t(ctx, 'scrollTo', v, 0, 0);
          const frames: number[][] = await t(ctx, 'wheelStream', v, events, { coalesce, frameMs });
          const label = `${name}, ${coalesce ? 'coalesced' : 'raw'}, ${Math.round(1000 / frameMs)} Hz`;
          const withInput = frames.filter((f) => f[0]! > 0);
          const stalled = withInput.filter((f) => f[1] === 0).length;
          const maxLag = Math.max(...frames.map((f) => Math.abs(f[2]!)));
          const finalLag = Math.abs(frames[frames.length - 1]![2]!);
          const uploadMean = frames.reduce((a, f) => a + f[3]!, 0) / frames.length;
          const rowsMax = Math.max(...frames.map((f) => f[4]!));
          const rowsOver = frames.filter((f) => f[4]! > Math.ceil(Math.abs(f[1]!) / linePx) + 1).length;
          console.log(`    ${label}: ${withInput.length} frames with input, ${stalled} stalled, max lag ${maxLag.toFixed(2)} CSS px, final lag ${finalLag.toFixed(2)}, uploads ${Math.round(uploadMean)} B/frame, max ${rowsMax} rows laid out`);
          soft(stalled === 0, `${label}: ${stalled} of ${withInput.length} frames with wheel input did not scroll`);
          soft(maxLag < 0.01, `${label}: scroll lagged the input by up to ${maxLag.toFixed(1)} CSS px`);
          soft(finalLag < 0.01, `${label}: scroll ended ${finalLag.toFixed(1)} CSS px from the input`);
          // Only rows entering the viewport are laid out: no full re-layout or re-upload while scrolling.
          soft(rowsOver === 0, `${label}: ${rowsOver} frames laid out more rows than entered the viewport`);
          soft(uploadMean <= 4096, `${label}: ${Math.round(uploadMean)} B uploaded per frame`);
        }
      }
    }
    // Notched wheels still animate, and a fast spin (an event every frame) moves on every frame.
    await t(ctx, 'scrollTo', v, 0, 0);
    const spin: [number, number, number][] = [];
    for (let k = 0; k < 20; k++) spin.push([k * 16, 0, 3]);
    const sf: number[][] = await t(ctx, 'wheelStream', v, spin, { mode: 1 });
    const first = sf.find((f) => f[0]! > 0)!;
    soft(first[1]! > 0 && first[1]! < 3 * linePx, `notched wheel did not animate (first frame moved ${first[1]} CSS px)`);
    const spinStalled = sf.filter((f) => f[0]! > 0 && f[1] === 0).length;
    soft(spinStalled === 0, `fast notched spin: ${spinStalled} frames with input did not scroll`);
    soft(Math.abs(sf[sf.length - 1]![2]!) < 0.01, `notched spin ended ${sf[sf.length - 1]![2]} CSS px from the input`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();

    // A recorded Chrome-on-macOS trackpad session (M2 Max, 120 Hz): integer deltas, mostly ≥ 50 px,
    // one coalesced event per frame, on a 4000×2410 canvas.
    const big = await open(2, 2000, 1205);
    const bv = await t(big, 'create', { gen: { lines: 100_000 }, width: 2000, height: 1205, smooth: true });
    // Let the async font-load re-layout (one full viewport) happen before measuring.
    await big.page.waitForTimeout(100);
    await t(big, 'settle');
    const recorded = JSON.parse(readFileSync(join(here, 'fixtures/trackpad-chrome-mac-120hz.json'), 'utf8')).events;
    const rf: number[][] = await t(big, 'wheelStream', bv, recorded, { coalesce: false, frameMs: 1000 / 120 });
    const rIn = rf.filter((f) => f[0]! > 0);
    // Input the editor couldn't apply (at the top edge) leaves no lag and is not a stall.
    const rStalled = rIn.filter((f) => f[1] === 0 && f[2] !== 0).length;
    const rLag = Math.max(...rf.map((f) => Math.abs(f[2]!)));
    const rRowsOver = rf.filter((f) => f[4]! > Math.ceil(Math.abs(f[1]!) / linePx) + 1).length;
    console.log(`    recorded Chrome/macOS session, 120 Hz, 4000×2410: ${rIn.length} frames with input, ${rStalled} stalled, max lag ${rLag.toFixed(2)} CSS px, uploads ${Math.round(rf.reduce((a, f) => a + f[3]!, 0) / rf.length)} B/frame`);
    soft(rStalled === 0, `recorded session: ${rStalled} of ${rIn.length} frames with wheel input did not scroll`);
    soft(rLag < 0.01, `recorded session: scroll lagged the input by up to ${rLag.toFixed(1)} CSS px`);
    soft(rRowsOver === 0, `recorded session: ${rRowsOver} frames laid out more rows than entered the viewport`);
    check(failures.length === 0, failures.join('; '));
    check(big.errors.length === 0, big.errors.join('\n'));
    await big.context.close();
  },

  async longLine() {
    const ctx = await open(1);
    const doc = `short line\n${'0123456789abcdef'.repeat(65_536)}\nend`; // 1 MB line
    const v = await t(ctx, 'create', { doc, width: 640, height: 200 });
    const { cellW, dpr } = await t(ctx, 'info', v);
    for (const col of [0, 4096, 500_000, 1_048_000]) {
      await t(ctx, 'scrollTo', v, 0, (col * cellW) / dpr);
      const png = await shot(ctx, v);
      check((await t(ctx, 'ink', png)) > 0.01, `nothing drawn at column ${col}`);
      if (col === 500_000) {
        const err = await golden(ctx, 'long-line-col500000', png);
        check(!err, err);
      }
    }
    const counters = await t(ctx, 'counters', v);
    // The long row lays out one horizontal window (H_BLOCK-aligned, plus H_EXTRA columns).
    check(counters[12] <= 4096 + 200, `long line drew ${counters[12]} instances`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },
};

interface SamplingNode {
  callFrame: { functionName: string; url: string; lineNumber: number };
  selfSize: number;
  children: SamplingNode[];
}

async function timing(): Promise<void> {
  const cases: [string, Record<string, unknown>, number, number][] = [
    ['1M lines', { lines: 1_000_000 }, 0, 37],
    ['5 MB single line', { repeat: 'const x = [1, 2, 3]; ', count: 250_000 }, 23, 0],
  ];
  for (const [name, gen, dx, dy] of cases) {
    const ctx = await open(1, 1400, 1000);
    const t0 = performance.now();
    const v = await t(ctx, 'create', { gen, width: 1200, height: 900 });
    const createMs = performance.now() - t0;
    await ctx.page.evaluate(
      ([i, x, y]) => {
        const tt = (window as any).t;
        for (let f = 0; f < 600; f++) tt.wheel(i, x, y);
      },
      [v, dx, dy] as const,
    );
    const s = await t(ctx, 'stats', v);
    console.log(`  ${name}: create+first frame ${createMs.toFixed(0)} ms; p50 ${s.total.p50.toFixed(2)} ms, p95 ${s.total.p95.toFixed(2)} ms, max ${s.total.max.toFixed(2)} ms over ${s.frames} frames (${s.overBudget} over budget)`);
    console.log(`    stages p95: ${Object.entries(s.stages as Record<string, { p95: number }>).map(([k, x]) => `${k} ${x.p95.toFixed(2)}`).join(', ')}`);
    await ctx.context.close();
  }
}

let failed = 0;
console.log(`browser ${browser.version()}`);
for (const [name, fn] of Object.entries(tests)) {
  if (ONLY && name !== ONLY) continue;
  const t0 = performance.now();
  try {
    await fn();
    console.log(`✓ ${name} (${Math.round(performance.now() - t0)} ms)`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}: ${(e as Error).message}`);
  }
}
if (TIMING) {
  console.log('timing (lockstep, not gated):');
  await timing();
}
await browser.close();
server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
