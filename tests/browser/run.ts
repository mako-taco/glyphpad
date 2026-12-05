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
import { build } from 'esbuild';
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
const MIME: Record<string, string> = { '.js': 'text/javascript', '.html': 'text/html', '.woff2': 'font/woff2', '.map': 'application/json', '.json': 'application/json', '.wasm': 'application/wasm' };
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
// Plugin bundles import 'glyphpad'; the import map resolves it to the core bundle the harness uses.
writeFileSync(
  join(outDir, 'index.html'),
  '<!doctype html><html><head><script type="importmap">{"imports":{"glyphpad":"/packages/core/dist/index.bench.js","glyphpad/gpu":"/packages/core/dist/gpu.bench.js","glyphpad/canvas2d":"/packages/core/dist/canvas2d.bench.js","glyphpad/stats":"/packages/core/dist/stats.bench.js","glyphpad/overlay":"/packages/core/dist/overlay.bench.js","glyphpad/gutter":"/packages/core/dist/gutter.bench.js","glyphpad/active-line":"/packages/core/dist/active-line.bench.js","glyphpad/brackets":"/packages/core/dist/brackets.bench.js","glyphpad/indent-guides":"/packages/core/dist/indent-guides.bench.js","glyphpad/occurrences":"/packages/core/dist/occurrences.bench.js","glyphpad/whitespace":"/packages/core/dist/whitespace.bench.js","glyphpad/panel":"/packages/core/dist/panel.bench.js","glyphpad/search":"/packages/core/dist/search.bench.js","glyphpad/tooltip":"/packages/core/dist/tooltip.bench.js","glyphpad/highlight":"/packages/core/dist/highlight.bench.js","glyphpad/lang-lezer":"/packages/core/dist/lang-lezer.bench.js","glyphpad/lang-textmate":"/packages/core/dist/lang-textmate.bench.js","glyphpad/themes/dark":"/packages/core/dist/themes/dark.bench.js","glyphpad/themes/light":"/packages/core/dist/themes/light.bench.js","glyphpad/announce":"/packages/core/dist/announce.bench.js","glyphpad/fold":"/packages/core/dist/fold.bench.js","@lezer/common":"/packages/core/node_modules/@lezer/common/dist/index.js","@lezer/lr":"/packages/core/node_modules/@lezer/lr/dist/index.js","@lezer/highlight":"/packages/core/node_modules/@lezer/highlight/dist/index.js","@lezer/javascript":"/packages/core/node_modules/@lezer/javascript/dist/index.js"}}</script></head><body style="margin:0"></body></html>',
);

// The Lezer parse worker, bundled: import maps don't apply in workers.
await build({ entryPoints: [join(here, 'lezer.worker.js')], outfile: join(outDir, 'lezer.worker.js'), bundle: true, format: 'esm', logLevel: 'warning' });

const browser: Browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--font-render-hinting=none', `--js-flags=--allow-natives-syntax ${process.env.JSFLAGS ?? ''}`],
});

interface Ctx {
  page: Page;
  context: BrowserContext;
  errors: string[];
}

async function open(dpr = 1, width = 1000, height = 700, hasTouch = false): Promise<Ctx> {
  const context = await browser.newContext({ deviceScaleFactor: dpr, viewport: { width, height }, hasTouch });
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
const PY_SAMPLE = [
  'import re',
  '',
  '@dataclass',
  'class Item(Base):',
  '    """An item."""',
  '    def total(self, n: int = 2) -> float:',
  '        # price times n',
  '        return self.price * n if n > 0 else None',
  '',
  'print(f"{len(items)} items", r"\\d+")',
].join('\n');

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

function sorted(o: Record<string, number>): string {
  return JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

// One 16 B heap number per frame is 9.6 KB per window, in every window. V8 itself allocates a
// little at interrupt checks (lazy feedback vectors, finalizing concurrently compiled code), which
// lands in whichever bundle function is running: a few one-off samples, under 1 KB.
const ALLOC_BUDGET = 1024;

/** Best of up to 3 sampled 600-frame scroll windows: bytes attributed to `bundles`. */
async function sampleAllocations(cdp: CDPSession, ctx: Ctx, v: number, bundles: string[]): Promise<number> {
  await cdp.send('HeapProfiler.enable');
  const src = new Map(bundles.map((b) => [b, readFileSync(join(root, b), 'utf8').split('\n')]));
  // TestClock.step stands in for the browser calling the rAF callback with a time argument.
  const EXEMPT = new Set(['step']);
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
      const bundle = bundles.find((b) => cf.url.endsWith(b));
      const inBundle = bundle !== undefined;
      const own = cf.url ? (inBundle ? `${bundle!.split('/')[2]}:${cf.functionName || '(anonymous)'}:${cf.lineNumber + 1}` : null) : owner;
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
    console.log(`    window ${w + 1}, 600 scroll frames: ${total} B sampled in ${bundles.length > 1 ? 'the bundles' : 'the bundle'}; exempt ${JSON.stringify(Object.fromEntries(exempt))}`);
    for (const [f, b] of [...byFn].sort((x, y) => y[1] - x[1]).slice(0, 16)) {
      const [pkg, , line] = f.split(':');
      console.log(`      ${b} B ${f}: ${src.get(`/packages/${pkg}/dist/index.bench.js`)?.[Number(line) - 1]?.trim().slice(0, 120)}`);
    }
    best = Math.min(best, total);
    if (total === 0) break;
  }
  return best;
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

  async canvas2dRenderer() {
    // §7.4: the Canvas2D renderer draws what the WebGL2 one does (glyph coverage gamma aside).
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const docs: [string, object][] = [
        ['sample', { doc: SAMPLE }],
        ['highlight', { doc: SAMPLE, ext: ['js', 'lightSyntax', 'fontStyles'] }],
        ['dark', { doc: lines(200), theme: { background: '#1e1e1e', foreground: '#d4d4d4' } }],
      ];
      for (const [name, opts] of docs) {
        const gl = await t(ctx, 'create', { ...opts, width: 560, height: 220 });
        const c2 = await t(ctx, 'create', { ...opts, width: 560, height: 220, top: 240, renderer: 'canvas2d' });
        check((await t(ctx, 'rendererOf', c2)) === 'canvas2d', 'view did not use the Canvas2D renderer');
        if (name === 'dark') {
          for (const v of [gl, c2]) await t(ctx, 'scrollTo', v, 1000.5, 17);
        }
        await t(ctx, 'setSel', gl, [[3, 40]]);
        await t(ctx, 'setSel', c2, [[3, 40]]);
        const a = await shot(ctx, gl);
        const b = await shot(ctx, c2);
        const diff = await t(ctx, 'diff', a, b);
        check(diff.pctOver32 < 0.5, `${name} dpr${dpr}: Canvas2D differs from WebGL2: ${JSON.stringify(diff)}`);
        const err = await golden(ctx, `canvas2d-${name}-dpr${dpr}`, b);
        check(!err, err);
      }
      if (dpr === 1) {
        // Without WebGL2 the view falls back by itself; GPU passes are skipped and only their
        // fallback2d runs (§7.5.6).
        const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220, top: 480, noWebgl2: true, ext: ['sink', 'devicePass'] });
        check((await t(ctx, 'rendererOf', v)) === 'canvas2d', 'no automatic Canvas2D fallback');
        await t(ctx, 'edit', v, 0, 0, 'x');
        const log = await t(ctx, 'extLog');
        check(JSON.stringify(log.unsupported) === '["device-scoped"]', `renderpassunsupported ${JSON.stringify(log.unsupported)}`);
        check(log.fallback >= 1 && log.deviceSetups === 0 && log.errors.length === 0, `fallback2d ${log.fallback}×, setupDevice ${log.deviceSetups}×, errors ${JSON.stringify(log.errors)}`);
        const ink = await t(ctx, 'ink', await shot(ctx, v));
        check(ink > 0.02, `fallback view drew nothing (ink ${ink})`);
      }
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  // Three context losses within a minute (§7.6.4) move a Device's views to the Canvas2D renderer:
  // a private view gets a fresh canvas, two views of a shared Device move to one Canvas2D Device.
  async contextLossFallback() {
    const ctx = await open(1);
    const p = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220 });
    const a = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220, top: 240, shared: true });
    const b = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220, top: 480, shared: true });
    for (const v of [p, a, b]) await t(ctx, 'countContextEvents', v);
    const before = await shot(ctx, p);
    const cycle = async (v: number, restore: boolean): Promise<void> => {
      await t(ctx, 'loseContext', v);
      await ctx.page.waitForFunction((i) => (window as any).t.rendererOf(i) === 'canvas2d' || (window as any).t.contextLost(i), v);
      if (!restore) return;
      await t(ctx, 'restoreContext', v);
      await ctx.page.waitForFunction((i) => !(window as any).t.contextLost(i), v);
      await ctx.page.waitForTimeout(30);
    };
    for (const v of [p, a]) {
      await cycle(v, true);
      await cycle(v, true);
      check((await t(ctx, 'rendererOf', v)) === 'webgl2', 'fell back after two losses');
      await cycle(v, false);
      check((await t(ctx, 'rendererOf', v)) === 'canvas2d', 'no Canvas2D fallback after three losses');
    }
    check((await t(ctx, 'rendererOf', b)) === 'canvas2d', 'second shared view stayed on WebGL2');
    check(await t(ctx, 'sameDevice', a, b), 'shared views moved to different Canvas2D Devices');
    for (const v of [p, a, b]) {
      const e = await t(ctx, 'contextEventsOf', v);
      check(e.lost === 3 && e.restored === 2, `view ${v} context events ${JSON.stringify(e)}`);
    }
    await t(ctx, 'scrollTo', p, 0, 0);
    await t(ctx, 'settle');
    const after = await shot(ctx, p);
    writeFileSync(join(outDir, 'context-fallback.png'), Buffer.from(after.split(',')[1]!, 'base64'));
    const d = await t(ctx, 'diff', before, after);
    check(d.pctOver32 < 0.5, `Canvas2D render after fallback differs: ${JSON.stringify(d)}`);
    await t(ctx, 'edit', b, 0, 0, 'x');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  // §7.6.4: 50 editors on shared Devices of at most 25 Surfaces each. A context loss reaches only
  // one Device's 25 editors, and their restore is spread over frames under the device budget.
  async manySurfacesContextLoss() {
    const ctx = await open(1, 1000, 1400);
    check(await t(ctx, 'groupShares'), 'GpuDevice.create({ group }) does not share by group');
    const ids: number[] = [];
    for (let k = 0; k < 50; k++) {
      ids.push(await t(ctx, 'create', { doc: SAMPLE, width: 196, height: 136, left: (k % 5) * 200, top: Math.floor(k / 5) * 140, shared: true, sharedOptions: { maxSurfacesPerDevice: 25 } }));
    }
    await t(ctx, 'settle');
    check((await t(ctx, 'deviceCount', ids)) === 2, `50 views on ${await t(ctx, 'deviceCount', ids)} Devices, expected 2`);
    const first = ids.slice(0, 25);
    const second = ids.slice(25);
    check((await t(ctx, 'deviceCount', first)) === 1, 'the first 25 views are not on one Device');
    const before = await shot(ctx, ids[3]!);
    await t(ctx, 'loseContext', ids[3]);
    await ctx.page.waitForFunction((i) => (window as any).t.contextLost(i), ids[3]);
    check(!(await t(ctx, 'contextLost', ids[30])), 'the loss reached the other Device');
    const { counts, left } = await t(ctx, 'restoreAndTrack', first);
    console.log(`    restore of 25 Surfaces over ${counts.length} frames: ${counts.join(' ')}`);
    check(left === 0, `${left} views did not restore`);
    check(Math.max(...counts) < 25, 'every Surface restored in one frame');
    await t(ctx, 'settle');
    const after = await shot(ctx, ids[3]!);
    const d = await t(ctx, 'diff', before, after);
    check(d.pctOver32 < 0.5, `render after restore differs: ${JSON.stringify(d)}`);
    check((await t(ctx, 'deviceCount', second)) === 1, 'the second Device changed');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  // §7.6.3 overlay presentation: one page-wide canvas draws every editor at its rectangle.
  async overlayPresentation() {
    const ctx = await open(1);
    const ref = await t(ctx, 'create', { doc: SAMPLE, width: 400, height: 200, left: 0, top: 0 });
    // Kept inside the viewport, since an element screenshot scrolls the page to its element.
    const a = await t(ctx, 'create', { doc: SAMPLE, width: 400, height: 200, left: 440, top: 200, overlay: true });
    const b = await t(ctx, 'create', { doc: SAMPLE, width: 400, height: 200, left: 440, top: 440, overlay: true });
    await t(ctx, 'settle');
    check(await t(ctx, 'sameDevice', a, b), 'overlay views on different Devices');
    const want = await shot(ctx, ref);
    for (const v of [a, b]) {
      const d = await t(ctx, 'diff', want, await shot(ctx, v));
      check(d.pctOver32 < 0.5, `overlay view ${v} differs from a private one: ${JSON.stringify(d)}`);
    }
    // Only b redraws on an edit; a keeps its pixels (preserveDrawingBuffer).
    await t(ctx, 'edit', b, 0, 0, '// x\n');
    check((await t(ctx, 'diff', want, await shot(ctx, a))).pctOver32 < 0.5, 'a lost its pixels when b redrew');
    check((await t(ctx, 'diff', want, await shot(ctx, b))).pctOver32 > 0.5, 'b did not redraw');
    await t(ctx, 'edit', b, 0, 5, '');
    // Page scroll moves the editors; the overlay re-measures and redraws them.
    await t(ctx, 'scrollPage', 100);
    writeFileSync(join(outDir, 'overlay-scrolled.png'), await ctx.page.screenshot());
    for (const v of [a, b]) {
      const d = await t(ctx, 'diff', want, await shot(ctx, v));
      check(d.pctOver32 < 0.5, `overlay view ${v} wrong after page scroll: ${JSON.stringify(d)}`);
    }
    check((await t(ctx, 'rendererOf', a)) === 'webgl2', 'overlay view not on WebGL2');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  // Benchmark B8 (life/many-editors, plan §7.6.3): private, shared-copy and shared-overlay Devices
  // at 4, 16, 50 and 200 editors. Reported only; shared modes must use a single WebGL context.
  async manyEditors() {
    const small = 'function f(n) {\n  return n < 2 ? n : f(n - 1) + f(n - 2);\n}\nconst x = f(10);\n';
    console.log('    mode     n   create ms  contexts  backbuffers MB  visible  all-dirty frame ms (frames)  type ms');
    for (const mode of ['private', 'copy', 'overlay']) {
      for (const n of [4, 16, 50, 200]) {
        const ctx = await open(1);
        const r = await t(ctx, 'manyEditors', mode, n, small);
        console.log(
          `    ${mode.padEnd(8)} ${String(n).padStart(3)} ${r.createMs.toFixed(0).padStart(10)} ${String(r.contexts).padStart(9)} ${r.mb.toFixed(1).padStart(15)} ${String(r.visible).padStart(8)} ${r.allMs.toFixed(1).padStart(19)} (${r.allFrames.toFixed(1)}) ${r.typeMs.toFixed(2).padStart(8)}`,
        );
        if (mode !== 'private') check(r.contexts === 1 && r.devices === 1, `${mode} with ${n} editors used ${r.devices} Devices`);
        await ctx.context.close();
      }
    }
  },

  async canvas2dScroll() {
    // Timing is reported, not checked (benchmarks run by hand, §19): a full-page scroll redraw.
    const ctx = await open(2);
    const res: Record<string, unknown> = {};
    for (const renderer of ['webgl2', 'canvas2d']) {
      const v = await t(ctx, 'create', { doc: lines(100_000), width: 1200, height: 800, renderer });
      await t(ctx, 'scrollTiming', v, 60, 37);
      res[renderer] = await t(ctx, 'scrollTiming', v, 300, 37);
      await t(ctx, 'destroy', v);
    }
    console.log(`    scroll frame ms (1200×800 CSS px, DPR 2): ${JSON.stringify(res)}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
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
    // Focused, with a multi-line selection and cursors: the caret blinks (on the frame clock) and
    // the selection layer is rebuilt every scrolled frame.
    await t(ctx, 'focus', v);
    await t(ctx, 'setSel', v, [[100, 5000], [40_000], [400_000]]);
    const cdp: CDPSession = await ctx.context.newCDPSession(ctx.page);
    // Warm up: the same pattern, so slabs, atlas pages and optimized code exist before measuring.
    await t(ctx, 'scrollLoop', v, 1500, 37);
    // Then everything the frame reaches is compiled with TurboFan, and the same pattern runs again:
    // V8 otherwise reaches its top tier for once-per-frame functions after thousands of frames,
    // at a different point in every run.
    const optimized = await t(ctx, 'optimizeAll', v);
    await t(ctx, 'scrollLoop', v, 300, 37);
    console.log(`    ${optimized} functions compiled with TurboFan before measuring`);
    const best = await sampleAllocations(cdp, ctx, v, ['/packages/core/dist/index.bench.js']);
    await t(ctx, 'setClock', true);
    check(best < ALLOC_BUDGET, `scrolling allocated ${best} B in the bundle in the best window`);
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

  async passesDirectPath() {
    // §7.5.1: with no pass enabled the editor draws straight to the canvas, with exactly the GL
    // calls of an editor without passes; after a fling the blur fades out, the frame graph returns
    // to that path, and the post targets are released 2 s later.
    const ctx = await open(1);
    const doc = lines(2000);
    const plain = await t(ctx, 'create', { doc, width: 560, height: 300 });
    const fx = await t(ctx, 'create', { doc, width: 560, height: 300, top: 320, effects: { blur: true } });
    const lineH = (await t(ctx, 'info', plain)).lineH;
    // Configured but off (velocity pinned at 0 while scrolling).
    await t(ctx, 'pinVelocity', fx, 0);
    await t(ctx, 'settle');
    for (let k = 0; k < 3; k++) {
      await t(ctx, 'resetSpies');
      await t(ctx, 'wheel', plain, 0, 3 * lineH);
      await t(ctx, 'wheel', fx, 0, 3 * lineH);
      const a = await t(ctx, 'spy', plain);
      const b = await t(ctx, 'spy', fx);
      check(sorted(a.calls) === sorted(b.calls), `GL calls differ with a disabled pass:\n  ${sorted(a.calls)}\n  ${sorted(b.calls)}`);
      check(b.calls.bindFramebuffer === 1 && !b.calls.bindBufferBase && !b.calls.drawArrays, `disabled pass touched GL: ${sorted(b.calls)}`);
    }
    let info = await t(ctx, 'passInfo', fx);
    const spyOff = await t(ctx, 'spy', fx);
    const base = (await t(ctx, 'spy', plain)).live;
    check(info.passesRun === 0 && info.targetsAlive === 0 && sorted(spyOff.live) === sorted(base), `disabled pass allocated: ${JSON.stringify(info)} ${sorted(spyOff.live)} vs ${sorted(base)}`);
    console.log(`    disabled pass: ${Object.values(spyOff.calls as Record<string, number>).reduce((x, y) => x + y, 0)} GL calls per scroll frame, same as without passes; no program compiled (lazy setup)`);

    // A fling: the blur switches on and holds frames.
    await t(ctx, 'pinVelocity', fx, null);
    for (let f = 0; f < 8; f++) await t(ctx, 'wheel', fx, 0, 60);
    info = await t(ctx, 'passInfo', fx);
    const spyOn = await t(ctx, 'spy', fx);
    check(info.passesRun === 1 && info.holds.includes('motionBlur'), `blur not on during a fling: ${JSON.stringify(info)}`);
    check(info.targetsAlive === 1 && spyOn.live.Framebuffer === base.Framebuffer + 1, `one pass should use the scene target only: ${JSON.stringify(info)} ${JSON.stringify(spyOn.live)}`);
    const cc = info.cursorCoords;
    check(Math.abs(info.cursor[0] - cc.left * info.dpr) < 1 && Math.abs(info.cursor[1] - cc.top * info.dpr) < 1, `FrameInfo.mainCursor ${info.cursor} vs coordsAtPos ${JSON.stringify(cc)}`);
    console.log(`    fling: velocity ${info.velocity[1].toFixed(0)} px/s, ${info.passesRun} pass, ${(info.gpuMemory / 1e6).toFixed(2)} MB of targets`);
    // It follows the eased end of the scroll on held frames, then the loop goes idle on the direct path.
    let frames = 0;
    for (; frames < 120 && (await t(ctx, 'passInfo', fx)).framePending; frames++) await t(ctx, 'step');
    info = await t(ctx, 'passInfo', fx);
    check(!info.framePending && info.holds.length === 0, `frames still held after ${frames} frames: ${JSON.stringify(info)}`);
    // The content stopped, so the blur is off at once (whatever the smoothed velocity still says);
    // with no hold left, nothing runs another frame.
    check(info.passesRun === 0 && info.scrollDelta[1] === 0, `last frame not on the direct path: ${JSON.stringify(info)}`);
    console.log(`    blur ended ${frames} held frames (${((frames * 1000) / 60).toFixed(0)} ms) after the fling, then idle`);
    await t(ctx, 'scrollTo', plain, (await t(ctx, 'info', fx)).scrollTop);
    const d = await t(ctx, 'diff', await shot(ctx, plain), await shot(ctx, fx));
    check(d.meanAbs === 0, `final frame differs from an editor without the plugin: ${JSON.stringify(d)}`);
    // Targets go 2 s after the last post pass is disabled.
    check((await t(ctx, 'spy', fx)).live.Framebuffer === base.Framebuffer + 1, 'scene target released early');
    await ctx.page.waitForTimeout(2200);
    const released = (await t(ctx, 'spy', fx)).live;
    check(released.Framebuffer === base.Framebuffer && released.Texture === base.Texture, `scene target not released 2 s after the blur ended: ${sorted(released)}`);
    // Removing the plugin drops the frame graph: the same GL calls again.
    await t(ctx, 'setEffects', fx, null);
    await t(ctx, 'settle');
    await t(ctx, 'resetSpies');
    await t(ctx, 'wheel', plain, 0, lineH);
    await t(ctx, 'wheel', fx, 0, lineH);
    const a = await t(ctx, 'spy', plain);
    const b = await t(ctx, 'spy', fx);
    check(sorted(a.calls) === sorted(b.calls), `GL calls differ after removing the plugin:\n  ${sorted(a.calls)}\n  ${sorted(b.calls)}`);
    check((await t(ctx, 'passInfo', fx)).passes.length === 0, 'passes left after removing the plugin');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async scrollJumps() {
    // A programmatic scroll of many lines (cmd+up/down) cuts to near the target and eases the last
    // 4 frames; none of it is reported as motion, so the motion blur stays off.
    const ctx = await open(1);
    const doc = `${lines(2000)}\n${'x'.repeat(4000)}`;
    const v = await t(ctx, 'create', { doc, width: 560, height: 300, effects: { blur: true } });
    const { lineH, maxScrollTop } = await t(ctx, 'info', v);
    type F = { top: number; left: number; vx: number; vy: number; passes: number };
    const still = (fs: F[]) => fs.every((f) => f.vx === 0 && f.vy === 0 && f.passes === 0);
    const target = Math.min(maxScrollTop, 500 * lineH);
    let fs: F[] = await t(ctx, 'scrollJump', v, target, 30);
    const done = fs.findIndex((f) => f.top === target);
    const monotonic = fs.every((f, k) => k === 0 || f.top >= fs[k - 1]!.top);
    check(fs[0]!.top < target && target - fs[0]!.top <= 150 && monotonic && done > 0 && done <= 6, `jump didn't ease its end: ${JSON.stringify(fs.slice(0, 8))}`);
    check(still(fs), `jump reported motion or blurred: ${JSON.stringify(fs.slice(0, 8))}`);
    await t(ctx, 'settle');
    // Far on both axes (cmd+down to the end of a long line): the horizontal cuts, the vertical eases.
    fs = await t(ctx, 'scrollJump', v, 0, 30, 2000);
    check(fs[0]!.left === 2000 && fs[0]!.top > 0 && fs.at(-1)!.top === 0 && still(fs), `diagonal jump: ${JSON.stringify(fs.slice(0, 6))}`);
    await t(ctx, 'settle');
    // A one-line scroll moves directly and still counts as motion.
    const top = (await t(ctx, 'info', v)).scrollTop;
    fs = await t(ctx, 'scrollJump', v, top + lineH, 1);
    check(fs[0]!.top === top + lineH && fs[0]!.vy > 0, `one-line scroll: ${JSON.stringify(fs)}`);
    console.log(`    eased end: ${done + 1} frames at 0 px/s, no blur`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async motionBlurGolden() {
    // §7.5.7: a fixed scrollVelocity through the benchmark hooks gives a deterministic blur.
    const doc = [SAMPLE, SAMPLE, SAMPLE].join('\n');
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc, width: 560, height: 220, effects: { blur: true } });
      // On a shared Device (another Surface's region of one canvas) the result must be the same.
      // Created first: `create` settles, which never ends while a pinned velocity holds frames.
      const sv = await t(ctx, 'create', { doc, width: 560, height: 220, top: 240, shared: true, effects: { blur: true } });
      const crisp = await shot(ctx, v);
      await t(ctx, 'pinVelocity', v, 3000);
      await t(ctx, 'pinVelocity', sv, 3000);
      await t(ctx, 'step', 3);
      const blurred = await shot(ctx, v);
      const err = await golden(ctx, `motion-blur-dpr${dpr}`, blurred);
      check(!err, err);
      const d = await t(ctx, 'diff', crisp, blurred);
      check(d.pctOver32 > 2, `blur not visible: ${JSON.stringify(d)}`);
      const ds = await t(ctx, 'diff', blurred, await shot(ctx, sv));
      check(ds.pctOver32 < 0.5, `shared-Device blur differs: ${JSON.stringify(ds)}`);
      await t(ctx, 'pinVelocity', v, null);
      await t(ctx, 'pinVelocity', sv, null);
      await t(ctx, 'settle');
      const back = await t(ctx, 'diff', crisp, await shot(ctx, v));
      check(back.meanAbs === 0, `not crisp after the blur: ${JSON.stringify(back)}`);
      console.log(`    DPR ${dpr}: ${d.pctOver32.toFixed(1)}% of pixels changed by the blur; shared Device matches; crisp after`);
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async zeroAllocBlur() {
    // Zero allocation per frame with the motion blur on for the whole window (core and plugin).
    const ctx = await open(1);
    await t(ctx, 'setClock', false);
    // SwiftShader runs the blur far past the 2 ms GPU allowance; a pass held over budget isn't a steady state.
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, spy: false, effects: { blur: true, budget: { gpuMs: 100 } } });
    const cdp: CDPSession = await ctx.context.newCDPSession(ctx.page);
    await t(ctx, 'scrollLoop', v, 1500, 37);
    // The first per-pass GPU timing deoptimizes the code that stores it, so optimize after one has landed.
    for (let k = 0; k < 40 && !(await t(ctx, 'passInfo', v)).passes.some((p: any) => p.gpuUs >= 0); k++) await t(ctx, 'scrollLoop', v, 50, 37);
    await t(ctx, 'scrollLoop', v, 300, 37);
    const optimized = await t(ctx, 'optimizeAll', v);
    await t(ctx, 'scrollLoop', v, 300, 37);
    const info = await t(ctx, 'passInfo', v);
    check(info.passesRun === 1 && info.holds.includes('motionBlur'), `blur not on while scrolling: ${JSON.stringify(info)}`);
    console.log(`    ${optimized} functions compiled with TurboFan; blur on at ${info.velocity[1].toFixed(0)} px/s`);
    const best = await sampleAllocations(cdp, ctx, v, await ctx.page.evaluate(() => (window as any).t.PLUGIN_BUNDLES));
    check((await t(ctx, 'passInfo', v)).passesRun === 1, 'blur switched off during the measured windows');
    await t(ctx, 'setClock', true);
    check(best < ALLOC_BUDGET, `scrolling with the blur allocated ${best} B in the best window`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async passFailures() {
    // §7.5.5: context loss re-runs setup with ctx.restored; a failing pass is disabled, reported,
    // and the chain keeps drawing without it.
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: [SAMPLE, SAMPLE].join('\n'), width: 560, height: 220, effects: { blur: true, probe: true } });
    await t(ctx, 'onPassError', v);
    await t(ctx, 'pinVelocity', v, 3000);
    await t(ctx, 'step', 3);
    const before = await shot(ctx, v);
    check((await t(ctx, 'passInfo', v)).passesRun === 2, 'blur and probe should both run');
    await t(ctx, 'loseContext', v);
    await ctx.page.waitForFunction(() => (window as any).t.contextLost(0));
    await t(ctx, 'step', 3);
    await t(ctx, 'restoreContext', v);
    await ctx.page.waitForFunction(() => !(window as any).t.contextLost(0));
    await ctx.page.waitForTimeout(50);
    await t(ctx, 'step', 5);
    let info = await t(ctx, 'passInfo', v);
    check(JSON.stringify(info.probeSetups) === '[false,true]', `setup should re-run once with restored: ${JSON.stringify(info.probeSetups)}`);
    check(info.passesRun === 2 && info.passes.every((p: { failed: boolean }) => !p.failed), `passes after restore: ${JSON.stringify(info.passes)}`);
    const d = await t(ctx, 'diff', before, await shot(ctx, v));
    check(d.pctOver32 < 0.5, `blur after restore differs: ${JSON.stringify(d)}`);
    // A shader that doesn't compile and a pass that throws in render.
    await t(ctx, 'setEffects', v, { blur: true, broken: true, throws: true });
    await t(ctx, 'step', 5);
    info = await t(ctx, 'passInfo', v);
    check(info.errors.broken && info.errors.throws, `errors not reported: ${JSON.stringify(info.errors)}`);
    check((await ctx.page.evaluate(() => (window as any).t.passErrorEvents)) === 2, 'passerror should fire once per failed pass');
    check(info.passesRun === 1, `only the blur should still run: ${JSON.stringify(info.passes)}`);
    const d2 = await t(ctx, 'diff', before, await shot(ctx, v));
    check(d2.pctOver32 < 0.5, `blur with failed passes differs: ${JSON.stringify(d2)}`);
    console.log(`    restore re-ran setup (restored=true); disabled: ${Object.keys(info.errors).join(', ')}; broken shader: ${String(info.errors.broken).split('\n')[0]}`);
    await t(ctx, 'pinVelocity', v, null);
    await t(ctx, 'settle');
    check(!(await t(ctx, 'passInfo', v)).framePending, 'frames still running after the blur');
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
          // Lag is input sent minus scrolled. Under 4 CSS px a frame (SLOW_PX at DPR 2) the scroll
          // follows the input's smoothed speed, within a few px of it; faster, it is 1:1. When the
          // gesture ends, up to FILL_FRAMES (slow: SLOW_LEAD) frames continue at its last speed.
          const last = frames.findLastIndex((f) => f[0]! > 0);
          const maxLag = Math.max(...frames.slice(0, last + 1).map((f) => Math.abs(f[2]!)));
          const finalLag = frames[frames.length - 1]![2]!;
          const lastStep = Math.abs(frames[last]![1]!);
          const ahead = -finalLag;
          const uploadMean = frames.reduce((a, f) => a + f[3]!, 0) / frames.length;
          const rowsMax = Math.max(...frames.map((f) => f[4]!));
          const rowsOver = frames.filter((f) => f[4]! > Math.ceil(Math.abs(f[1]!) / linePx) + 1).length;
          console.log(`    ${label}: ${withInput.length} frames with input, ${stalled} stalled, max lag ${maxLag.toFixed(2)} CSS px, final lag ${finalLag.toFixed(2)}, uploads ${Math.round(uploadMean)} B/frame, max ${rowsMax} rows laid out`);
          soft(stalled === 0, `${label}: ${stalled} of ${withInput.length} frames with wheel input did not scroll`);
          soft(maxLag <= 6, `${label}: scroll was up to ${maxLag.toFixed(1)} CSS px from the input`);
          soft(ahead > -0.01 && ahead <= 3 * lastStep + 3.5, `${label}: scroll ended ${ahead.toFixed(1)} CSS px past the input (last step ${lastStep})`);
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
    // Filled frames run ahead of the input by at most two steps; the events after them take it back,
    // except across a reversal, which keeps the offset rather than jumping the other way.
    const rMaxStep = Math.max(...rf.map((f) => Math.abs(f[1]!)));
    const rLag = Math.max(...rf.map((f) => Math.abs(f[2]!)));
    const rRowsOver = rf.filter((f) => f[4]! > Math.ceil(Math.abs(f[1]!) / linePx) + 1).length;
    console.log(`    recorded Chrome/macOS session, 120 Hz, 4000×2410: ${rIn.length} frames with input, ${rStalled} stalled, max lag ${rLag.toFixed(2)} CSS px, uploads ${Math.round(rf.reduce((a, f) => a + f[3]!, 0) / rf.length)} B/frame`);
    soft(rStalled === 0, `recorded session: ${rStalled} of ${rIn.length} frames with wheel input did not scroll`);
    soft(rLag <= 2 * rMaxStep, `recorded session: scroll was ${rLag.toFixed(1)} CSS px from the input`);
    soft(rRowsOver === 0, `recorded session: ${rRowsOver} frames laid out more rows than entered the viewport`);
    check(failures.length === 0, failures.join('; '));
    check(big.errors.length === 0, big.errors.join('\n'));
    await big.context.close();
  },

  async trackpadGaps() {
    // macOS at 120 Hz skips a frame's trackpad event about one frame in ten (the next frame gets two;
    // recorded on an M-series MacBook: `75 0 0 217 71`). A frame with no event mid-gesture is filled
    // at the gesture's speed and taken back from the events after it, so the content never stops for
    // a frame and then jumps twice as far.
    const ctx = await open(2, 1000, 700);
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, smooth: true, effects: { blur: true } });
    const frameMs = 1000 / 120;
    const events: [number, number, number][] = [];
    // A flick: speeds up over 12 frames from fractional deltas (a trackpad), then a momentum tail.
    let d = 60;
    for (let k = 0; d >= 1; k++, d *= k < 12 ? 1 : 0.97) {
      // Every 9th frame's event is late and arrives with the next one; every 23rd, two frames get
      // none and the third gets three (`0 0 217` in the recording).
      const late = k % 23 === 11 ? 2 : k % 9 === 4 || k % 23 === 12 ? 1 : 0;
      events.push([(k + late) * frameMs + 1, 0, k < 12 ? 0.25 + (d * (k + 1)) / 12 : Math.round(d * 2) / 2]);
    }
    events.sort((a, b) => a[0] - b[0]);
    const frames: number[][] = await t(ctx, 'wheelStream', v, events, { coalesce: true, frameMs });
    const last = frames.findLastIndex((f) => f[0]! > 0);
    const moving = frames.slice(1, last);
    const stopped = moving.filter((f) => f[1] === 0).length;
    // Largest step over the steps either side of it: 2 when a frame was skipped, ~1 when filled.
    // From frame 16: in the first 12 the flick is speeding up 12-fold, faster than smoothing that
    // stays within MAX_BEHIND of the input can even out.
    let worst = 0;
    for (let i = 16; i < moving.length - 1; i++) {
      const n = Math.max(Math.abs(moving[i - 1]![1]!), Math.abs(moving[i + 1]![1]!));
      if (n > 4) worst = Math.max(worst, Math.abs(moving[i]![1]!) / n);
    }
    const behind = Math.max(...frames.map((f) => f[2]!));
    const ahead = -frames[frames.length - 1]![2]!;
    console.log(`    ${moving.length} frames mid-gesture: ${stopped} stopped, worst step ${worst.toFixed(2)}× its neighbours, ended ${ahead.toFixed(2)} CSS px ahead`);
    check(stopped === 0, `${stopped} frames stopped mid-gesture`);
    check(worst < 1.5, `a step was ${worst.toFixed(2)}× its neighbours`);
    // Smoothing trails the input by at most MAX_BEHIND (6 device px).
    check(behind < 3.01, `scroll fell ${behind.toFixed(2)} CSS px behind the input`);
    check(ahead >= -0.01 && ahead < 4, `scroll ended ${ahead.toFixed(2)} CSS px ahead of the input`);
    const info = await t(ctx, 'passInfo', v);
    check(!info.framePending, 'frames still running after the gesture');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async trackpadTail() {
    // The end of a flick: macOS sends whole CSS px deltas, so a scroll slowing from 6 to 0 px a frame
    // arrives as 2 2 1 2 1 1 0 1 0 0 1. Drawn as sent, the text ticks; smoothed, each frame's step
    // shrinks evenly, at fractional positions (antialiased by the glyph shader), and the scroll
    // comes to rest on a whole device pixel.
    const ctx = await open(2, 1000, 700);
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, smooth: true });
    const frameMs = 1000 / 120;
    const events: [number, number, number][] = [];
    let acc = 0;
    let k = 0;
    for (let speed = 6; speed > 0.05; speed *= 0.96, k++) {
      acc += speed;
      const d = Math.floor(acc);
      acc -= d;
      if (d > 0) events.push([k * frameMs + 1, 0, d]);
    }
    const frames: number[][] = await t(ctx, 'wheelStream', v, events, { coalesce: true, frameMs });
    const steps = frames.map((f) => f[1]!);
    const end = steps.findLastIndex((x) => x !== 0);
    // A tick: a step more than half a CSS px off the average of its neighbours. Smoothing starts on
    // the gesture's third input frame (SMOOTH_RUN); the first frames move 1:1.
    let ticks = 0;
    for (let i = 4; i < end; i++) if (Math.abs(steps[i]! - (steps[i - 1]! + steps[i + 1]!) / 2) > 0.5) ticks++;
    const fractional = frames.filter((f) => Math.abs(f[5]! - Math.round(f[5]!)) > 0.01).length;
    const rest = frames[frames.length - 1]!;
    console.log(`    ${events.length} events over ${k} frames: ${ticks} ticks in ${end} moving frames, ${fractional} frames at fractional offsets, rest ${(-rest[2]!).toFixed(2)} CSS px past the input`);
    console.log(`    steps: ${steps.slice(0, end + 1).map((x) => x.toFixed(2)).join(' ')}`);
    check(ticks === 0, `${ticks} ticks while slowing down`);
    check(fractional > 10, `only ${fractional} frames drawn at fractional offsets`);
    check(Math.abs(rest[5]! - Math.round(rest[5]!)) < 1e-9, `at rest on a fractional offset ${rest[5]}`);
    check(Math.abs(rest[2]!) <= 3.01, `rested ${rest[2]} CSS px from the input`);
    check(!(await t(ctx, 'passInfo', v)).framePending, 'frames still running at rest');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async typing() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: '', width: 480, height: 200 });
    check(await t(ctx, 'focus', v), 'focus() did not focus the input element');
    check((await t(ctx, 'context', v, 'editorFocus')) === true, 'editorFocus not set');
    const kb = ctx.page.keyboard;
    await kb.type('hello');
    await kb.press('Enter');
    await kb.type('world');
    await kb.press('Backspace');
    await kb.press('Backspace');
    check((await t(ctx, 'text', v)) === 'hello\nwor', `typed ${JSON.stringify(await t(ctx, 'text', v))}`);
    // Unbound arrows move the textarea caret natively; the editor selection follows.
    await kb.press('ArrowLeft');
    await kb.press('ArrowLeft');
    await kb.type('X');
    check((await t(ctx, 'text', v)) === 'hello\nwXor', `after ArrowLeft ×2: ${JSON.stringify(await t(ctx, 'text', v))}`);
    await kb.press('ArrowUp');
    await kb.type('Y');
    check((await t(ctx, 'text', v)) === 'heYllo\nwXor', `after ArrowUp: ${JSON.stringify(await t(ctx, 'text', v))}`);
    await kb.press('Shift+ArrowLeft');
    const sel = await t(ctx, 'sel', v);
    check(sel.ranges[0][0] === 3 && sel.ranges[0][1] === 2, `Shift+ArrowLeft selected ${JSON.stringify(sel)}`);
    check((await t(ctx, 'context', v, 'hasSelection')) === true, 'hasSelection not set');
    await kb.press('ArrowRight');
    // Platform undo and redo arrive as historyUndo / historyRedo and run the editor's history.
    await kb.press('Control+z');
    check((await t(ctx, 'text', v)) === 'hello\nwXor', `undo: ${JSON.stringify(await t(ctx, 'text', v))}`);
    await kb.press('Control+z');
    check((await t(ctx, 'text', v)) === 'hello\nwor', `second undo: ${JSON.stringify(await t(ctx, 'text', v))}`);
    await kb.press('Control+Shift+z');
    check((await t(ctx, 'text', v)) === 'hello\nwXor', `redo: ${JSON.stringify(await t(ctx, 'text', v))}`);
    check((await t(ctx, 'context', v, 'canRedo')) === true, 'canRedo not set');
    // Native up/down keeps its goal column across a short line (the window isn't rewritten).
    const g = await t(ctx, 'create', { doc: 'abcdef\n\nabcdef', width: 480, height: 200, top: 440 });
    await t(ctx, 'focus', g);
    await t(ctx, 'setSel', g, [[12]]);
    await kb.press('ArrowUp');
    await kb.press('ArrowUp');
    check(JSON.stringify((await t(ctx, 'sel', g)).ranges) === '[[4,4]]', `ArrowUp ×2 over an empty line went to ${JSON.stringify(await t(ctx, 'sel', g))}`);
    // The platform's select-all selects the textarea's window, which means the whole document.
    const big = await t(ctx, 'create', { doc: lines(50), width: 480, height: 200, top: 220 });
    await t(ctx, 'focus', big);
    await t(ctx, 'setSel', big, [[2000]]);
    await kb.press('Control+a');
    const all = await t(ctx, 'sel', big);
    check(all.ranges[0][0] === 0 && all.ranges[0][1] === lines(50).length, `select-all selected ${JSON.stringify(all)}`);
    // Tab moves focus out (no trap).
    await kb.press('Tab');
    check(!(await t(ctx, 'input', big)).focused, 'Tab did not move focus out of the editor');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async ime() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'ab\ncd', width: 480, height: 200, hooks: {} });
    const cdp: CDPSession = await ctx.context.newCDPSession(ctx.page);
    await t(ctx, 'focus', v);
    await t(ctx, 'setSel', v, [[2]]);
    await t(ctx, 'hookLog');
    await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
    check(await t(ctx, 'composing', v), 'composition did not start');
    check((await t(ctx, 'context', v, 'composing')) === true, 'composing context key not set');
    await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
    check((await t(ctx, 'text', v)) === 'abにほ\ncd', `composing text not shown inline: ${JSON.stringify(await t(ctx, 'text', v))}`);
    await t(ctx, 'settle');
    const err = await golden(ctx, 'ime-composing-dpr1', await shot(ctx, v));
    check(!err, err);
    await cdp.send('Input.insertText', { text: '日本' });
    check(!(await t(ctx, 'composing', v)), 'composition did not end');
    check((await t(ctx, 'text', v)) === 'ab日本\ncd', `committed ${JSON.stringify(await t(ctx, 'text', v))}`);
    const log = (await t(ctx, 'hookLog')).filter((e: unknown[]) => e[0] === 'composition');
    const phases = log.map((e: unknown[]) => e[1]).join(',');
    check(phases === '0,1,1,1,2', `composition hook phases ${phases}`);
    check(log[2][2] === 'にほ' && log[2][3] === 2 && log[2][4] === 4, `composition update info ${JSON.stringify(log[2])}`);
    check(log[4][2] === '日本', `composition end data ${JSON.stringify(log[4])}`);
    // One undo removes the whole composition; previews never reached the history.
    await ctx.page.keyboard.press('Control+z');
    check((await t(ctx, 'text', v)) === 'ab\ncd', `undo after IME: ${JSON.stringify(await t(ctx, 'text', v))}`);
    // With several cursors the composed text is replicated to each.
    await t(ctx, 'setSel', v, [[1], [4]]);
    await cdp.send('Input.imeSetComposition', { text: 'k', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: 'か' });
    check((await t(ctx, 'text', v)) === 'aかb\ncかd', `multi-cursor IME: ${JSON.stringify(await t(ctx, 'text', v))}`);
    const sel = await t(ctx, 'sel', v);
    check(JSON.stringify(sel.ranges) === '[[2,2],[6,6]]', `cursors after multi-cursor IME ${JSON.stringify(sel)}`);
    await ctx.page.keyboard.press('Control+z');
    check((await t(ctx, 'text', v)) === 'ab\ncd', `undo after multi-cursor IME: ${JSON.stringify(await t(ctx, 'text', v))}`);
    // A composition replacing a selection.
    await t(ctx, 'setSel', v, [[0, 2]]);
    await cdp.send('Input.imeSetComposition', { text: 'x', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: 'xyz' });
    check((await t(ctx, 'text', v)) === 'xyz\ncd', `IME over a selection: ${JSON.stringify(await t(ctx, 'text', v))}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async inputHooks() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: '', width: 480, height: 200, hooks: { consumeCode: 'KeyQ', consumeIntent: 'insertLineBreak' } });
    await t(ctx, 'focus', v);
    const kb = ctx.page.keyboard;
    await kb.type('aqb');
    await kb.press('Enter');
    check((await t(ctx, 'text', v)) === 'ab', `hooks didn't consume q and Enter: ${JSON.stringify(await t(ctx, 'text', v))}`);
    const log = await t(ctx, 'hookLog');
    const downs = log.filter((e: unknown[]) => e[0] === 'keydown');
    check(downs.length === 4 && downs.every((e: unknown[]) => e[2] === true && e[3] === false), `keydown hook calls ${JSON.stringify(downs)}`);
    check(log.some((e: unknown[]) => e[0] === 'keyup' && e[1] === 'KeyB'), 'keyup hook not called');
    const intents = log.filter((e: unknown[]) => e[0] === 'beforeinput').map((e: unknown[]) => e[1]);
    check(intents.join(',') === 'insertText,insertText,insertLineBreak', `beforeinput intents ${intents.join(',')}`);
    check(log[0][0] === 'focus', `focus hook not called first: ${JSON.stringify(log[0])}`);
    await t(ctx, 'blur', v);
    check((await t(ctx, 'hookLog')).some((e: unknown[]) => e[0] === 'blur'), 'blur hook not called');
    check((await t(ctx, 'context', v, 'editorFocus')) === false, 'editorFocus still set after blur');
    // A disabled intent does nothing and leaves the textarea alone.
    const w = await t(ctx, 'create', { doc: 'abc', width: 480, height: 200, top: 220, intents: { deleteContentBackward: null } });
    await t(ctx, 'focus', w);
    await t(ctx, 'setSel', w, [[3]]);
    await kb.press('Backspace');
    check((await t(ctx, 'text', w)) === 'abc', 'disabled deleteContentBackward still deleted');
    check((await t(ctx, 'input', w)).value === 'abc', 'disabled intent edited the textarea');
    await kb.press('Delete');
    check((await t(ctx, 'text', w)) === 'abc', 'Delete at the end changed the document');
    // Commands through view.exec, including view-level ones.
    const x = await t(ctx, 'create', { doc: lines(300), width: 480, height: 200, top: 440 });
    check(await t(ctx, 'exec', x, 'editor.scrollPageDown'), 'scrollPageDown returned false');
    const info = await t(ctx, 'info', x);
    check(info.scrollTop > 0, 'scrollPageDown did not scroll');
    check(await t(ctx, 'exec', x, 'editor.cursorPageDown'), 'cursorPageDown returned false');
    check((await t(ctx, 'sel', x)).ranges[0][1] > 0, 'cursorPageDown did not move the cursor');
    await t(ctx, 'setSel', x, [[0], [100]]);
    check(await t(ctx, 'exec', x, 'editor.cancel'), 'cancel returned false with two cursors');
    check((await t(ctx, 'sel', x)).ranges.length === 1, 'cancel did not drop the secondary cursor');
    check(!(await t(ctx, 'exec', x, 'editor.cancel')), 'cancel applied with nothing to cancel');
    check(await t(ctx, 'exec', x, 'editor.scrollToLine', { line: 250, align: 'top' }), 'scrollToLine returned false');
    check(Math.abs((await t(ctx, 'info', x)).scrollTop - 250 * (info.lineH / info.dpr)) < 1, 'scrollToLine top misplaced');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async clipboard() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'one two\nthree', width: 480, height: 200 });
    await t(ctx, 'focus', v);
    await t(ctx, 'setSel', v, [[0, 3], [4, 7]]);
    const c = await t(ctx, 'copy', v);
    check(c.prevented && c.plain === 'one\ntwo', `copy wrote ${JSON.stringify(c)}`);
    const cut = await t(ctx, 'copy', v, true);
    check((await t(ctx, 'text', v)) === ' \nthree', `cut left ${JSON.stringify(await t(ctx, 'text', v))}`);
    // Pasting the private payload back distributes the ranges over the two cursors.
    await t(ctx, 'paste', v, cut.plain, cut.payload);
    check((await t(ctx, 'text', v)) === 'one two\nthree', `paste back gave ${JSON.stringify(await t(ctx, 'text', v))}`);
    // Line-wise: copy with an empty selection takes the line; paste puts it above the cursor line.
    await t(ctx, 'setSel', v, [[10]]);
    const line = await t(ctx, 'copy', v);
    check(line.plain === 'three\n', `line-wise copy wrote ${JSON.stringify(line.plain)}`);
    await t(ctx, 'paste', v, line.plain, line.payload);
    check((await t(ctx, 'text', v)) === 'one two\nthree\nthree', `line-wise paste gave ${JSON.stringify(await t(ctx, 'text', v))}`);
    await t(ctx, 'paste', v, 'X\r\nY');
    check((await t(ctx, 'text', v)) === 'one two\nthree\nthX\nYree', `plain paste gave ${JSON.stringify(await t(ctx, 'text', v))}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async pointer() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220 });
    const at = await t(ctx, 'pagePos', v, 5);
    await ctx.page.mouse.click(at.x, at.y);
    check((await t(ctx, 'input', v)).focused, 'click did not focus the editor');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[5,5]]', `click put the cursor at ${JSON.stringify(await t(ctx, 'sel', v))}`);
    const to = await t(ctx, 'pagePos', v, 25);
    await ctx.page.keyboard.down('Shift');
    await ctx.page.mouse.click(to.x, to.y);
    await ctx.page.keyboard.up('Shift');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[5,25]]', `shift-click selected ${JSON.stringify(await t(ctx, 'sel', v))}`);
    const a = await t(ctx, 'pagePos', v, 2);
    const b = await t(ctx, 'pagePos', v, 40);
    await ctx.page.mouse.move(a.x, a.y);
    await ctx.page.mouse.down();
    await ctx.page.mouse.move(b.x, b.y, { steps: 4 });
    await ctx.page.mouse.up();
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[2,40]]', `drag selected ${JSON.stringify(await t(ctx, 'sel', v))}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async mouseMatrix() {
    // The gesture matrix of plan §9.2 with real input events (Linux defaults: Alt adds cursors, Ctrl copies on drop).
    const ctx = await open(1);
    const page = ctx.page;
    const mouse = page.mouse;
    const kb = page.keyboard;
    const DOC = ['alpha beta gamma', 'delta epsilon', 'zeta eta theta', 'iota kappa', 'lambda mu nu'].join('\n');
    const v = await t(ctx, 'create', { doc: DOC, width: 560, height: 220 });
    const p = (pos: number): Promise<{ x: number; y: number }> => t(ctx, 'pagePos', v, pos);
    const sel = async (): Promise<string> => JSON.stringify((await t(ctx, 'sel', v)).ranges);
    const text = (): Promise<string> => t(ctx, 'text', v);
    const reset = async (ranges: number[][] = [[0]]): Promise<void> => {
      await t(ctx, 'edit', v, 0, (await text()).length, DOC);
      await t(ctx, 'setSel', v, ranges);
      await page.waitForTimeout(600); // let the click counter expire
    };
    const drag = async (from: number, to: number, opts: { button?: 'left' | 'middle'; clickCount?: number } = {}): Promise<void> => {
      const a = await p(from);
      const b = await p(to);
      await mouse.move(a.x, a.y);
      for (let c = 1; c < (opts.clickCount ?? 1); c++) {
        await mouse.down({ clickCount: c });
        await mouse.up({ clickCount: c });
      }
      await mouse.down({ button: opts.button ?? 'left', clickCount: opts.clickCount ?? 1 });
      await mouse.move(b.x, b.y, { steps: 5 });
      await t(ctx, 'settle');
      await mouse.up({ button: opts.button ?? 'left' });
    };

    // Click, shift-click, drag.
    let a = await p(3);
    await mouse.click(a.x, a.y);
    check((await sel()) === '[[3,3]]', `click: ${await sel()}`);
    check((await t(ctx, 'input', v)).focused, 'click did not focus');
    a = await p(20);
    await kb.down('Shift');
    await mouse.click(a.x, a.y);
    await kb.up('Shift');
    check((await sel()) === '[[3,20]]', `shift-click: ${await sel()}`);
    await reset();
    await drag(2, 40);
    check((await sel()) === '[[2,40]]', `drag: ${await sel()}`);

    // Double-click selects a word; double-click-drag extends by words.
    await reset();
    a = await p(7);
    await mouse.dblclick(a.x, a.y);
    check((await sel()) === '[[6,10]]', `double-click: ${await sel()}`);
    await reset();
    await drag(7, 19, { clickCount: 2 });
    check((await sel()) === '[[6,22]]', `double-click-drag: ${await sel()}`);
    await reset();
    await drag(19, 7, { clickCount: 2 });
    check((await sel()) === '[[22,6]]', `double-click-drag backwards: ${await sel()}`);

    // Triple-click selects the line with its break; triple-click-drag extends by lines.
    await reset();
    a = await p(20);
    await mouse.click(a.x, a.y, { clickCount: 3 });
    check((await sel()) === '[[17,31]]', `triple-click: ${await sel()}`);
    await reset();
    await drag(20, 50, { clickCount: 3 });
    check((await sel()) === '[[17,57]]', `triple-click-drag: ${await sel()}`);

    // Alt-click adds a cursor; Alt-clicking it again removes it; Alt-drag adds a range.
    await reset([[2]]);
    a = await p(20);
    await kb.down('Alt');
    await mouse.click(a.x, a.y);
    check((await sel()) === '[[2,2],[20,20]]', `alt-click: ${await sel()}`);
    await page.waitForTimeout(600);
    await mouse.click(a.x, a.y);
    check((await sel()) === '[[2,2]]', `alt-click on a cursor: ${await sel()}`);
    await kb.up('Alt');
    await reset([[0, 5]]);
    await kb.down('Alt');
    await drag(17, 22);
    await kb.up('Alt');
    check((await sel()) === '[[0,5],[17,22]]', `alt-drag: ${await sel()}`);
    check((await t(ctx, 'sel', v)).main === 1, 'alt-drag range is not the main one');

    // Box selection: Shift+Alt+drag and middle-button drag; the keyboard continues the box.
    await reset();
    await kb.down('Shift');
    await kb.down('Alt');
    await drag(1, 35);
    await kb.up('Alt');
    await kb.up('Shift');
    check((await sel()) === '[[1,4],[18,21],[32,35]]', `shift-alt-drag box: ${await sel()}`);
    check(await t(ctx, 'exec', v, 'editor.boxSelectDown'), 'boxSelectDown after a mouse box');
    check((await sel()) === '[[1,4],[18,21],[32,35],[47,50]]', `box grown from the keyboard: ${await sel()}`);
    await reset();
    await drag(1, 35, { button: 'middle' });
    check((await sel()) === '[[1,4],[18,21],[32,35]]' && (await text()) === DOC, `middle-drag box: ${await sel()} ${JSON.stringify(await text())}`);
    // Lines shorter than the box get a cursor at their end; the head column may lie past every line end.
    await reset();
    const from = await p(43);
    const colEnd = await p(45);
    const lastLine = await p(69);
    await kb.down('Shift');
    await kb.down('Alt');
    await mouse.move(from.x, from.y);
    await mouse.down();
    await mouse.move(colEnd.x, lastLine.y, { steps: 3 });
    await mouse.up();
    await kb.up('Alt');
    await kb.up('Shift');
    check((await sel()) === '[[43,45],[56,56],[69,69]]', `box over short lines: ${await sel()}`);

    // Drag and drop: moves the selection (one undo step), copies with Ctrl, ignores drops inside it,
    // and a click inside it without dragging places the cursor.
    await reset([[6, 10]]);
    await drag(8, 22);
    check((await text()).startsWith('alpha  gamma\ndeltabeta epsilon'), `drag-move: ${JSON.stringify(await text())}`);
    check((await sel()) === '[[18,22]]', `selection after drop: ${await sel()}`);
    await kb.press('Control+z');
    check((await text()) === DOC, `undo after drop: ${JSON.stringify(await text())}`);
    await reset([[6, 10]]);
    await kb.down('Control');
    await drag(8, 22);
    await kb.up('Control');
    check((await text()).startsWith('alpha beta gamma\ndeltabeta epsilon'), `ctrl-drag copy: ${JSON.stringify(await text())}`);
    await reset([[6, 10]]);
    await drag(7, 9);
    check((await text()) === DOC && (await sel()) === '[[6,10]]', `drop inside the selection changed something: ${await sel()}`);
    await reset([[6, 10]]);
    a = await p(8);
    await mouse.click(a.x, a.y);
    check((await sel()) === '[[8,8]]', `click inside the selection: ${await sel()}`);

    // Gutter (the text padding until M6 adds gutters): click selects the line, drag extends by lines.
    await reset();
    const box = await page.locator(`#v${v}`).boundingBox();
    const l2 = await p(33);
    const l3 = await p(48);
    await mouse.click(box!.x + 1, l2.y);
    check((await sel()) === '[[31,46]]', `gutter click: ${await sel()}`);
    await reset();
    await mouse.move(box!.x + 1, l2.y);
    await mouse.down();
    await mouse.move(box!.x + 1, l3.y, { steps: 3 });
    await mouse.up();
    check((await sel()) === '[[31,57]]', `gutter drag: ${await sel()}`);

    // Right-click: the contextmenu event gets the position; the cursor moves unless it lands in the selection.
    await reset([[0, 5]]);
    await t(ctx, 'menusReset');
    a = await p(2);
    await mouse.click(a.x, a.y, { button: 'right' });
    check((await sel()) === '[[0,5]]', `right-click inside the selection moved it: ${await sel()}`);
    a = await p(20);
    await mouse.click(a.x, a.y, { button: 'right' });
    check((await sel()) === '[[20,20]]', `right-click outside: ${await sel()}`);
    const menus = await t(ctx, 'menusReset');
    check(JSON.stringify(menus) === '[{"pos":2,"inSelection":true},{"pos":20,"inSelection":false}]', `contextmenu events ${JSON.stringify(menus)}`);

    // Autoscroll: dragging below the viewport scrolls, faster further out, and extends the selection.
    const w = await t(ctx, 'create', { doc: lines(300), width: 480, height: 200, top: 240 });
    const wp = await t(ctx, 'pagePos', w, 10);
    const wbox = await page.locator(`#v${w}`).boundingBox();
    await mouse.move(wp.x, wp.y);
    await mouse.down();
    await mouse.move(wp.x, wbox!.y + wbox!.height + 10);
    await t(ctx, 'step', 30);
    const near = (await t(ctx, 'info', w)).scrollTop;
    await mouse.move(wp.x, wbox!.y + wbox!.height + 80);
    await t(ctx, 'step', 30);
    const far = (await t(ctx, 'info', w)).scrollTop - near;
    await mouse.up();
    check(near > 0, 'autoscroll did not scroll');
    check(far > near * 2, `autoscroll did not speed up with distance: ${near} then ${far}`);
    const ws = (await t(ctx, 'sel', w)).ranges[0];
    check(ws[0] === 10 && ws[1] > 20 * 69, `autoscroll selection ${JSON.stringify(ws)}`);
    check(!(await t(ctx, 'mouse', w)).active, 'gesture still active after release');

    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async touch() {
    // Tap, long-press with selection handles, handle drag, and panning with inertia (plan §9.3).
    const ctx = await open(1, 1000, 700, true);
    const page = ctx.page;
    const cdp: CDPSession = await ctx.context.newCDPSession(page);
    const touch = (type: string, x?: number, y?: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y: y!, id: 1 }] });
    const v = await t(ctx, 'create', { doc: lines(200), width: 480, height: 200 });
    const p = (pos: number): Promise<{ x: number; y: number }> => t(ctx, 'pagePos', v, pos);
    let a = await p(12);
    await touch('touchStart', a.x, a.y);
    await touch('touchEnd');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[12,12]]', `tap: ${JSON.stringify(await t(ctx, 'sel', v))}`);
    check(!(await t(ctx, 'mouse', v)).handles, 'tap showed handles');
    // Long-press selects the word and shows handles.
    a = await p(9);
    await touch('touchStart', a.x, a.y);
    await page.waitForTimeout(700);
    await touch('touchEnd');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[8,18]]', `long-press: ${JSON.stringify(await t(ctx, 'sel', v))}`);
    check((await t(ctx, 'mouse', v)).handles, 'long-press did not show handles');
    await t(ctx, 'settle');
    const err = await golden(ctx, 'touch-handles-dpr1', await shot(ctx, v));
    check(!err, err);
    // Dragging the end handle onto the next line extends the selection.
    const h = await t(ctx, 'handlePos', v, 1);
    const target = await p(69 + 30);
    await touch('touchStart', h.x, h.y);
    for (let k = 1; k <= 4; k++) await touch('touchMove', h.x + ((target.x - h.x) * k) / 4, h.y + ((target.y + (h.y - a.y) - h.y) * k) / 4);
    await t(ctx, 'settle');
    await touch('touchEnd');
    const hs = (await t(ctx, 'sel', v)).ranges[0];
    check(hs[0] === 8 && hs[1] === 69 + 30, `handle drag: ${JSON.stringify(hs)}`);
    check((await t(ctx, 'mouse', v)).handles, 'handles hidden after a handle drag');
    // A keyboard selection change hides them.
    await t(ctx, 'setSel', v, [[0]]);
    check(!(await t(ctx, 'mouse', v)).handles, 'handles still shown after another selection change');
    // Pan up quickly, release: the content keeps scrolling (inertia), then stops.
    a = await p(69 * 8);
    const pan = async (dy: number): Promise<void> => {
      await touch('touchStart', a.x, a.y);
      for (let k = 1; k <= 6; k++) {
        await touch('touchMove', a.x, a.y - (dy * k) / 6);
        await page.waitForTimeout(8);
      }
      await touch('touchEnd');
    };
    await pan(120);
    const atRelease = (await t(ctx, 'info', v)).scrollTop;
    check(atRelease > 60, `pan did not scroll: ${atRelease}`);
    await t(ctx, 'step', 120);
    const after = (await t(ctx, 'info', v)).scrollTop;
    check(after > atRelease + 20, `no inertia after the pan: ${atRelease} then ${after}`);
    check(!(await t(ctx, 'mouse', v)).active, 'inertia did not stop');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[0,0]]', 'panning moved the cursor');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async caretSelection() {
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220 });
      await t(ctx, 'focus', v);
      // A range over two lines (with the line break) and a second cursor.
      await t(ctx, 'setSel', v, [[4, 26], [70]], 0);
      const err = await golden(ctx, `caret-selection-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      // Without focus: inactive selection color, no caret.
      await t(ctx, 'blur', v);
      await t(ctx, 'settle');
      const err2 = await golden(ctx, `selection-unfocused-dpr${dpr}`, await shot(ctx, v));
      check(!err2, err2);
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async demoKeymap() {
    // The demo build with the VS Code keymap through @glyphpad/keys (Linux bindings: mod is Ctrl).
    const context = await browser.newContext({ viewport: { width: 1100, height: 700 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => void (m.type() === 'error' && errors.push(m.text())));
    await page.goto(`${origin}/apps/demo/dist/index.html`);
    await page.waitForFunction(() => (window as any).view?.hasFocus);
    const ev = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const view = window.view; ${fn} })()`) as Promise<T>;
    const text = () => ev<string>('return view.state.sliceDoc();');
    const cursors = () => ev<number>('view._input._catchUp(); return view.state.selection.count;');
    const reset = (doc: string, at = 0) => ev(`view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(doc)} }, selection: { anchor: ${at} } }); view.focus();`);
    const kb = page.keyboard;

    await reset('foo bar foo\nline two\nfoo end');
    for (let i = 0; i < 3; i++) await kb.press('Control+d');
    check((await cursors()) === 3, `Ctrl+D ×3 made ${await cursors()} cursors`);
    await kb.type('X');
    check((await text()) === 'X bar X\nline two\nX end', `typing over occurrences: ${JSON.stringify(await text())}`);
    await kb.press('Escape');
    check((await cursors()) === 1, 'Escape (editor.cancel) kept secondary cursors');
    await kb.press('Control+z');
    check((await text()) === 'foo bar foo\nline two\nfoo end', `Ctrl+Z: ${JSON.stringify(await text())}`);

    await reset('one\ntwo\nthree');
    await kb.press('Alt+ArrowDown');
    check((await text()) === 'two\none\nthree', `Alt+Down: ${JSON.stringify(await text())}`);
    // Linux: copy line is Ctrl+Shift+Alt+Down; Shift+Alt+Down adds a cursor below.
    await kb.press('Control+Shift+Alt+ArrowDown');
    check((await text()) === 'two\none\none\nthree', `Ctrl+Shift+Alt+Down: ${JSON.stringify(await text())}`);
    await kb.press('Control+Shift+k');
    check((await text()) === 'two\none\nthree', `Ctrl+Shift+K: ${JSON.stringify(await text())}`);

    // A chord shows its pending state, then runs.
    await reset('let a = 1;');
    await kb.press('Control+k');
    const hint = await page.textContent('#keys-status');
    check(hint?.includes('Ctrl+K'), `pending chord hint: ${JSON.stringify(hint)}`);
    await kb.press('Control+c');
    check((await text()) === '// let a = 1;', `Ctrl+K Ctrl+C: ${JSON.stringify(await text())}`);
    check((await page.textContent('#keys-status')) === '', 'pending hint not cleared');
    await kb.press('Control+/');
    check((await text()) === 'let a = 1;', `Ctrl+/: ${JSON.stringify(await text())}`);

    // Arrows and word motion are bound commands now.
    await reset('alpha beta gamma');
    await kb.press('Control+ArrowRight');
    await kb.press('Control+Shift+ArrowRight');
    await kb.type('Z');
    check((await text()) === 'alphaZ gamma', `Ctrl+Right, Ctrl+Shift+Right, type: ${JSON.stringify(await text())}`);

    // Palette: F1, filter, Enter runs the command and gives focus back to the editor.
    await reset('shout');
    await kb.press('Control+a');
    await kb.press('F1');
    check(await page.isVisible('.palette'), 'F1 did not open the palette');
    const shortcut = await page.textContent('.palette li:has(code:text-is("editor.selectAll")) kbd');
    check(shortcut === 'Ctrl+A', `palette shortcut for selectAll: ${JSON.stringify(shortcut)}`);
    await kb.type('uppercase');
    await kb.press('Enter');
    check(!(await page.isVisible('.palette')), 'palette still open after Enter');
    check((await text()) === 'SHOUT', `palette ran ${JSON.stringify(await text())}`);
    check(await ev<boolean>('return view.hasFocus;'), 'editor lost focus after the palette');
    await kb.press('Control+Shift+p');
    check(await page.isVisible('.palette'), 'Ctrl+Shift+P did not open the palette');
    await kb.press('ArrowDown');
    await kb.press('Escape');
    check(!(await page.isVisible('.palette')) && (await ev<boolean>('return view.hasFocus;')), 'Escape did not close the palette and refocus');

    // Tab indents until tab-focus mode (Ctrl+M), then moves focus out.
    await reset('x');
    await kb.press('Tab');
    check((await text()).length > 1, `Tab did not indent: ${JSON.stringify(await text())}`);
    await kb.press('Control+m');
    await kb.press('Tab');
    check(!(await ev<boolean>('return view.hasFocus;')), 'Tab with tabFocusMode did not move focus');
    await kb.press('Control+m');

    // Search (basicSetup): Ctrl+F seeds the panel from the selection, Enter and Shift+Enter in its
    // input move through matches, Escape closes it and gives focus back.
    await reset('ab x ab y ab');
    await kb.press('Shift+ArrowRight');
    await kb.press('Shift+ArrowRight');
    await kb.press('Control+f');
    // The panel mounts with the next frame and focuses its input.
    await page.waitForSelector('.glyphpad-search input[name=search]:focus', { timeout: 2000 });
    const sel = () => ev<number[]>('const s = view.state.selection; return [s.from(s.main), s.to(s.main)];');
    await kb.press('Enter');
    check(JSON.stringify(await sel()) === '[5,7]', `Enter in the search input selected ${JSON.stringify(await sel())}`);
    await kb.press('Enter');
    await kb.press('Shift+Enter');
    check(JSON.stringify(await sel()) === '[5,7]', `Shift+Enter selected ${JSON.stringify(await sel())}`);
    await kb.press('Escape');
    await page.waitForSelector('.glyphpad-search', { state: 'detached', timeout: 2000 });
    check(await ev<boolean>('return view.hasFocus;'), 'closing the search panel did not refocus the editor');
    // Auto-closed brackets (closeBrackets) and typing over them.
    await reset('');
    await kb.type('f(x)');
    check((await text()) === 'f(x)', `closeBrackets typing: ${JSON.stringify(await text())}`);

    // Keyboard shortcuts editor (Ctrl+K Ctrl+S): record a key for Find Next into the user layer.
    await kb.press('Control+k');
    await kb.press('Control+s');
    await page.waitForSelector('.keybindings:not([hidden]) input:focus', { timeout: 2000 });
    await kb.type('search.findNext');
    await page.locator('.keybindings tr[data-command="search.findNext"] button', { hasText: 'Add key' }).first().click();
    await kb.press('Control+Alt+n');
    await page.waitForFunction(() => (localStorage.getItem('glyphpad.keybindings') ?? '').includes('search.findNext'), undefined, { timeout: 2000 });
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('glyphpad.keybindings')!));
    check(JSON.stringify(saved) === '[{"key":"ctrl+alt+n","command":"search.findNext"}]', `user layer ${JSON.stringify(saved)}`);
    check((await page.locator('.keybindings tr[data-command="search.findNext"] kbd', { hasText: 'Ctrl+Alt+N' }).count()) === 1, 'the new key is not listed');
    await page.locator('.keybindings tr[data-command="search.findNext"] button', { hasText: 'Remove' }).click();
    check((await page.evaluate(() => localStorage.getItem('glyphpad.keybindings'))) === '[]', 'Remove kept the user binding');
    await kb.press('Escape');
    check(await page.isHidden('.keybindings'), 'Escape did not close the shortcuts editor');

    // Plugin showcase: the breakpoint gutter, trailing whitespace and the hover tooltip.
    // The language server's hover would take the tooltip slot.
    await page.uncheck('#lsp');
    for (const id of ['bp', 'trailing', 'hover']) await page.check(`#${id}`);
    await reset('let word = word;  ');
    // The breakpoint gutter widens the gutter with the next frame.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const at = await ev<{ x: number; y: number }>('const c = view.coordsAtPos(5); const r = view.dom.getBoundingClientRect(); return { x: r.left + c.left + 3, y: r.top + (c.top + c.bottom) / 2 };');
    await page.mouse.move(at.x, at.y - 20);
    await page.mouse.move(at.x, at.y);
    const tip = page.locator('.glyphpad-tooltip');
    await tip.waitFor({ timeout: 3000 });
    check((await tip.textContent()) === 'word: 2 occurrences', `hover tooltip ${JSON.stringify(await tip.textContent())}`);
    await page.mouse.move(at.x, at.y + 400);
    for (const id of ['bp', 'trailing', 'hover']) await page.uncheck(`#${id}`);

    check(errors.length === 0, errors.join('\n'));
    await context.close();
  },

  async demoMultiCursor() {
    // VS Code multi-cursor parity checklist (plan §20, M5 exit), driven through the demo's keymap
    // with real keys and mouse events. Linux bindings: mod is Ctrl, Alt adds cursors.
    const context = await browser.newContext({ viewport: { width: 1100, height: 700 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => void (m.type() === 'error' && errors.push(m.text())));
    await page.goto(`${origin}/apps/demo/dist/index.html`);
    await page.waitForFunction(() => (window as any).view?.hasFocus);
    const ev = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const view = window.view; ${fn} })()`) as Promise<T>;
    const text = () => ev<string>('return view.state.sliceDoc();');
    const ranges = () => ev<string>('view._input._catchUp(); const s = view.state.selection; const r = []; for (let i = 0; i < s.count; i++) r.push([s.anchor(i), s.head(i)]); return JSON.stringify(r);');
    const reset = async (doc: string, sel: number[][] = [[0]]) => {
      await ev(`view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(doc)} } }); view.dispatch({ selection: { anchor: ${sel[0]![0]}, head: ${sel[0]![1] ?? sel[0]![0]} } }); view.focus(); view.scrollTo({ top: 0, left: 0 });`);
      await page.waitForTimeout(550);
    };
    const at = (pos: number) => ev<{ x: number; y: number }>(`const c = view.coordsAtPos(${pos}); const r = view.dom.getBoundingClientRect(); return { x: r.left + c.left + view.metrics.cellW / view.metrics.dpr / 4, y: r.top + (c.top + c.bottom) / 2 };`);
    const kb = page.keyboard;
    const mouse = page.mouse;
    const results: [string, boolean, string][] = [];
    const item = async (name: string, fn: () => Promise<[boolean, string]>) => {
      try {
        const [ok, got] = await fn();
        results.push([name, ok, got]);
      } catch (e) {
        results.push([name, false, String(e)]);
      }
    };
    const DOC = 'let foo = 1;\nfoo += foo;\nconst food = foo;\n';

    await item('Ctrl+D selects the word, then adds the next whole-word match', async () => {
      await reset(DOC, [[5]]);
      await kb.press('Control+d');
      await kb.press('Control+d');
      return [(await ranges()) === '[[4,7],[13,16]]', await ranges()];
    });
    await item('Ctrl+K Ctrl+D skips the last match and moves on', async () => {
      await kb.press('Control+k');
      await kb.press('Control+d');
      return [(await ranges()) === '[[4,7],[20,23]]', await ranges()];
    });
    await item('typing replaces every selection; one undo reverts it', async () => {
      await kb.type('bar');
      const typed = await text();
      await kb.press('Control+z');
      return [typed === 'let bar = 1;\nfoo += bar;\nconst food = foo;\n' && (await text()) === DOC, typed];
    });
    await item('Ctrl+Shift+L selects all occurrences (whole words)', async () => {
      await reset(DOC, [[5]]);
      await kb.press('Control+Shift+l');
      return [(await ranges()) === '[[4,7],[13,16],[20,23],[38,41]]', await ranges()];
    });
    await item('Ctrl+F2 changes all occurrences', async () => {
      await reset(DOC, [[5]]);
      await kb.press('Control+F2');
      await kb.type('x');
      return [(await text()) === 'let x = 1;\nx += x;\nconst food = x;\n', await text()];
    });
    await item('Escape removes secondary cursors, keeping the primary one', async () => {
      await kb.press('Escape');
      return [(await ranges()) === '[[5,5]]', await ranges()];
    });
    await item('Shift+Alt+Down / Up add cursors below and above', async () => {
      await reset('abc\nabc\nabc\nabc', [[6]]);
      await kb.press('Shift+Alt+ArrowDown');
      await kb.press('Shift+Alt+ArrowUp');
      return [(await ranges()) === '[[2,2],[6,6],[10,10]]', await ranges()];
    });
    await item('Backspace and arrows act on every cursor', async () => {
      await kb.press('Backspace');
      await kb.press('ArrowLeft');
      await kb.type('>');
      return [(await text()) === '>ac\n>ac\n>ac\nabc', await text()];
    });
    await item('Ctrl+U undoes the last cursor operation', async () => {
      await reset('abc\nabc\nabc', [[1]]);
      await kb.press('Shift+Alt+ArrowDown');
      await kb.press('Shift+Alt+ArrowDown');
      await kb.press('Control+u');
      return [(await ranges()) === '[[1,1],[5,5]]', await ranges()];
    });
    await item('Alt+click adds a cursor; Alt+click on it removes it', async () => {
      await reset('one two three', [[1]]);
      const p = await at(5);
      await kb.down('Alt');
      await mouse.click(p.x, p.y);
      const added = await ranges();
      await page.waitForTimeout(550);
      await mouse.click(p.x, p.y);
      await kb.up('Alt');
      return [added === '[[1,1],[5,5]]' && (await ranges()) === '[[1,1]]', `${added} then ${await ranges()}`];
    });
    await item('Shift+Alt+drag makes a box; Ctrl+Shift+Alt+Right widens it', async () => {
      await reset('abcdef\nabcdef\nabcdef');
      const a = await at(1);
      const b = await at(17);
      await kb.down('Shift');
      await kb.down('Alt');
      await mouse.move(a.x, a.y);
      await mouse.down();
      await mouse.move(b.x, b.y, { steps: 4 });
      await mouse.up();
      await kb.up('Alt');
      await kb.up('Shift');
      const box = await ranges();
      await kb.press('Control+Shift+Alt+ArrowRight');
      return [box === '[[1,3],[8,10],[15,17]]' && (await ranges()) === '[[1,4],[8,11],[15,18]]', `${box} then ${await ranges()}`];
    });
    await item('typing into a box types on every line', async () => {
      await kb.type('Z');
      return [(await text()) === 'aZef\naZef\naZef', await text()];
    });
    await item('Shift+Alt+I puts a cursor at each line end of the selection', async () => {
      await reset('ab\ncd\nef', [[0, 7]]);
      await kb.press('Shift+Alt+i');
      await kb.type(';');
      return [(await text()) === 'ab;\ncd;\nef;', await text()];
    });
    await item('copy with several cursors, paste with as many: one piece per cursor', async () => {
      await reset('a1 b2 c3\n\n\n', [[0, 2]]);
      await ev(`view.dispatch({ selection: view.state.selection.constructor.fromArrays([0, 3, 6], [2, 5, 8], 3, 2) });`);
      await kb.press('Control+c');
      await ev(`view.dispatch({ selection: view.state.selection.constructor.fromArrays([9, 10, 11], [9, 10, 11], 3, 2) });`);
      await kb.press('Control+v');
      await page.waitForTimeout(100);
      return [(await text()) === 'a1 b2 c3\na1\nb2\nc3', await text()];
    });
    await item('double-click selects a word, triple-click the line', async () => {
      await reset('alpha beta\ngamma');
      const p = await at(7);
      await mouse.dblclick(p.x, p.y);
      const w = await ranges();
      await page.waitForTimeout(550);
      await mouse.click(p.x, p.y, { clickCount: 3 });
      return [w === '[[6,10]]' && (await ranges()) === '[[0,11]]', `${w} then ${await ranges()}`];
    });
    await item('dragging a selection moves it; Ctrl+Z puts it back', async () => {
      await reset('alpha beta\ngamma', [[0, 5]]);
      const a = await at(2);
      const b = await at(16);
      await mouse.move(a.x, a.y);
      await mouse.down();
      await mouse.move(b.x, b.y, { steps: 5 });
      await mouse.up();
      const moved = await text();
      await kb.press('Control+z');
      return [moved === ' beta\ngammaalpha' && (await text()) === 'alpha beta\ngamma', moved];
    });

    const failed = results.filter((r) => !r[1]);
    for (const [name, ok, got] of results) if (!ok || TIMING) console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${got}`}`);
    check(failed.length === 0, `${failed.length} of ${results.length} parity items failed`);
    check(errors.length === 0, errors.join('\n'));
    await context.close();
  },

  async demoLanguageServer() {
    // @glyphpad/lsp in the demo: the TypeScript language server runs in a Web Worker for the sample
    // document. Diagnostics arrive after edits, hover shows types, F12 and Ctrl+click (Linux) jump.
    const context = await browser.newContext({ viewport: { width: 1100, height: 700 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => void (m.type() === 'error' && errors.push(m.text())));
    await page.goto(`${origin}/apps/demo/dist/index.html`);
    await page.waitForFunction(() => (window as any).view?.hasFocus);
    const ev = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const view = window.view; ${fn} })()`) as Promise<T>;
    const at = (pos: number) => ev<{ x: number; y: number }>(`const c = view.coordsAtPos(${pos}); const r = view.dom.getBoundingClientRect(); return { x: r.left + c.left + view.metrics.cellW / view.metrics.dpr / 2, y: r.top + (c.top + c.bottom) / 2 };`);
    const head = () => ev<number>('view._input._catchUp(); const s = view.state.selection; return s.head(s.main);');
    const tooltip = () => page.evaluate(() => [...document.querySelectorAll('.glyphpad-tooltip')].map((e) => e.textContent).join(' | '));
    const DOC = 'interface Point {\n  x: number;\n}\n\nconst origin: Point = { x: 0 };\nconst label: number = "zero";\n';
    await ev(`view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(DOC)} }, selection: { anchor: 0 } }); view.focus(); view.scrollTo({ top: 0, left: 0 });`);

    // The worker loads the compiler and the standard library first; diagnostics follow the edit.
    const hovered = async (pos: number, want: string): Promise<string> => {
      let got = '';
      for (let i = 0; i < 40 && !got.includes(want); i++) {
        await page.mouse.move(5, 5);
        const p = await at(pos);
        await page.mouse.move(p.x, p.y);
        await page.waitForTimeout(500);
        got = await tooltip();
      }
      return got;
    };
    const labelPos = DOC.indexOf('label') + 1;
    const diag = await hovered(labelPos, '2322');
    check(diag.includes("Type 'string' is not assignable to type 'number'"), `diagnostic in the hover: ${JSON.stringify(diag)}`);
    check(diag.includes('const label: number'), `hover type: ${JSON.stringify(diag)}`);

    // Ctrl+click (Cmd+click on macOS) on a use jumps to the declaration.
    await page.mouse.move(5, 5);
    const mod = (await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform))) ? 'Meta' : 'Control';
    const use = DOC.indexOf('Point', DOC.indexOf('origin')) + 2;
    const p = await at(use);
    await page.keyboard.down(mod);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.up();
    await page.keyboard.up(mod);
    let pos = -1;
    for (let i = 0; i < 20 && pos !== DOC.indexOf('Point'); i++) {
      await page.waitForTimeout(100);
      pos = await head();
    }
    check(pos === DOC.indexOf('Point'), `Ctrl+click went to ${pos}, not ${DOC.indexOf('Point')}`);

    // F12 on `x` in the object literal jumps to the property.
    await ev(`view.dispatch({ selection: { anchor: ${DOC.indexOf('x: 0') + 1} } }); view.focus();`);
    await page.keyboard.press('F12');
    pos = -1;
    for (let i = 0; i < 20 && pos !== DOC.indexOf('x: number'); i++) {
      await page.waitForTimeout(100);
      pos = await head();
    }
    check(pos === DOC.indexOf('x: number'), `F12 went to ${pos}, not ${DOC.indexOf('x: number')}`);
    check(errors.length === 0, errors.join('\n'));
    await context.close();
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

  async widthScan() {
    // The idle width scan (horizontal scroll range) rescans only edited lines, and follows them
    // when lines are inserted or deleted before it runs.
    const ctx = await open(1);
    const docLines = Array.from({ length: 2000 }, (_, i) => (i === 1500 ? 'w'.repeat(50) : 'abcdefghij'));
    const v = await t(ctx, 'create', { doc: docLines.join('\n'), width: 640, height: 200 });
    const cols = async (): Promise<number> => (await t(ctx, 'info', v)).contentColumns;
    check((await cols()) === 50, `initial ${await cols()}`);
    // A longer line far above the longest.
    await t(ctx, 'edit', v, await t(ctx, 'lineEnd', v, 100), await t(ctx, 'lineEnd', v, 100), 'x'.repeat(70));
    check((await cols()) === 80, `after widening line 100: ${await cols()}`);
    // Shrinking the longest line rescans everything.
    await t(ctx, 'edit', v, (await t(ctx, 'lineEnd', v, 100)) - 70, await t(ctx, 'lineEnd', v, 100), '');
    check((await cols()) === 50, `after shrinking line 100: ${await cols()}`);
    // Two transactions before any idle work: widen line 1800, then insert lines above it.
    const e1800 = await t(ctx, 'lineEnd', v, 1800);
    await t(ctx, 'dispatchAll', v, [{ changes: { from: e1800, insert: 'y'.repeat(200) } }, { changes: { from: 0, insert: '\n'.repeat(300) } }]);
    check((await cols()) === 210, `after widening line 1800 then inserting lines above: ${await cols()}`);
    // Widen a line, then delete lines above it, in one go; and widen the last line.
    const e1990 = await t(ctx, 'lineEnd', v, 1990);
    const last = await t(ctx, 'lineEnd', v, 2299);
    await t(ctx, 'dispatchAll', v, [{ changes: [{ from: e1990, insert: 'z'.repeat(300) }, { from: last, insert: 'q'.repeat(400) }] }, { changes: { from: 0, to: 200 } }]);
    check((await cols()) === 410, `after widening lines 1990 and the last, then deleting lines above: ${await cols()}`);
    // Typing at the end of the longest line keeps it the longest without a rescan.
    const lastLine = (await t(ctx, 'info', v)).lineCount - 1;
    for (let i = 0; i < 5; i++) {
      const end = await t(ctx, 'lineEnd', v, lastLine);
      await t(ctx, 'edit', v, end, end, 'k');
    }
    check((await cols()) === 415, `after typing on the longest line: ${await cols()}`);
    // Lines inserted above the longest line move it; shrinking it afterwards still finds the next one.
    await t(ctx, 'edit', v, 0, 0, '\n\n\n');
    const e = await t(ctx, 'lineEnd', v, lastLine + 3);
    await t(ctx, 'edit', v, e - 415, e, '');
    check((await cols()) === 310, `after inserting lines above the longest line and emptying it: ${await cols()}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async extensionGoldens() {
    // §8.4, §8.5, §8.2: line numbers and a breakpoint gutter, mark and line decorations, a render layer.
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220, ext: ['sink', 'lines', 'breakpoints', 'decos', 'layer'] });
      const lay = await t(ctx, 'layout', v);
      check(lay.gutterX > 0 && lay.textX > lay.gutterX + 2 * lay.cellW, `gutter layout ${JSON.stringify(lay)}`);
      // The breakpoint gutter is right of the two line-number cells: a click there toggles a breakpoint.
      await t(ctx, 'setSel', v, [[3]]);
      const bp = await t(ctx, 'gutterPos', v, 1, 2);
      await ctx.page.mouse.click(bp.x, bp.y);
      await t(ctx, 'settle');
      const log = await t(ctx, 'extLog');
      check(JSON.stringify(log.gutter) === '[1]', `gutter pointerdown saw ${JSON.stringify(log.gutter)}`);
      check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[3,3]]', 'a handled gutter click changed the selection');
      const err = await golden(ctx, `extensions-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      // A click on a line number still selects the line.
      const ln = await t(ctx, 'gutterPos', v, 2, 0);
      await ctx.page.mouse.click(ln.x, ln.y);
      const sel = (await t(ctx, 'sel', v)).ranges[0];
      check(sel[0] === 53 && sel[1] > 53, `line-number click selected ${JSON.stringify(sel)}`);
      check(log.errors.length === 0 && (await t(ctx, 'extLog')).errors.length === 0, `exception sink: ${JSON.stringify(log.errors)}`);
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async fontStyleGoldens() {
    // §6.1: bold, italic and bold-italic glyphs from mark decorations; italic overhang isn't clipped,
    // and bold and italic from two overlapping marks combine.
    const doc = ['bold: fn(x) => {[]} Wjgy', 'ital: fn(x) => {[]} Wjgy', 'both: fn(x) => {[]} Wjgy', 'mixed: regular BOLDboth italic Wjgy'].join('\n');
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc, width: 420, height: 100, ext: ['sink', 'fontStyles'] });
      const err = await golden(ctx, `font-styles-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async highlightGoldens() {
    // §16: Lezer JavaScript highlighting with the light and dark syntax themes.
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220, ext: ['sink', 'js', 'lightSyntax'] });
      let err = await golden(ctx, `highlight-light-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      const d = await t(ctx, 'create', { doc: SAMPLE, width: 560, height: 220, top: 240, theme: { background: '#1e1e1e', foreground: '#d4d4d4' }, ext: ['sink', 'js', 'darkSyntax'] });
      err = await golden(ctx, `highlight-dark-dpr${dpr}`, await shot(ctx, d));
      check(!err, err);
      // Opening a block comment recolors the rest of the document; closing it restores the colors.
      const before = await shot(ctx, v);
      await t(ctx, 'edit', v, 0, 0, '/* ');
      err = await golden(ctx, `highlight-comment-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      await t(ctx, 'edit', v, 0, 3, '');
      const diff = await t(ctx, 'diff', before, await shot(ctx, v));
      check(diff.pctOver32 === 0, `colors after undoing the comment differ: ${JSON.stringify(diff)}`);
      check((await t(ctx, 'extLog')).errors.length === 0, 'exception sink saw errors');
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async parseAheadPause() {
    // While edits keep coming, the Lezer adapter parses only the highlighted window; the parse ahead
    // of it (IDLE_PARSE_AHEAD) resumes once typing pauses for TYPING_PAUSE_MS.
    const ctx = await open(1);
    const block = 'function f(a, b) {\n  const s = "text";\n  return a + b; // sum\n}\n';
    const doc = block.repeat(Math.ceil(600_000 / block.length));
    const v = await t(ctx, 'create', { doc, width: 560, height: 220, ext: ['js'] });
    const full = await t(ctx, 'treeLen', v);
    check(full >= 262_144, `initial parse ahead reached ${full}`);
    await t(ctx, 'edit', v, 10, 10, 'x');
    await t(ctx, 'step', 3);
    await t(ctx, 'settle');
    const typing = await t(ctx, 'treeLen', v);
    check(typing > 0 && typing < 65_536, `while typing the tree reached ${typing}`);
    // Each keystroke restarts the pause.
    await t(ctx, 'step', 12);
    await t(ctx, 'edit', v, 11, 11, 'y');
    await t(ctx, 'step', 12);
    await t(ctx, 'settle');
    check((await t(ctx, 'treeLen', v)) < 65_536, `the pause didn't restart after a keystroke: ${await t(ctx, 'treeLen', v)}`);
    await t(ctx, 'step', 12);
    await t(ctx, 'settle');
    const after = await t(ctx, 'treeLen', v);
    check(after >= 262_144, `after the pause the tree reached ${after}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async lezerWorker() {
    // Lezer parsing in a worker (glyphpad/lang-lezer-worker) draws what the main-thread parser
    // draws, before and after an edit, and answers bracket matching from the worker's pairs.
    const ctx = await open(1);
    const doc = `${SAMPLE}\nconst s = "(";\nf([1, 2]);\n`;
    const main = await t(ctx, 'create', { doc, width: 560, height: 260, ext: ['sink', 'js', 'lightSyntax'] });
    const work = await t(ctx, 'create', { doc, width: 560, height: 260, top: 280, ext: ['sink', 'jsWorker', 'lightSyntax'] });
    check(await t(ctx, 'lezerWorkerTokens', work), 'no tokens from the Lezer worker');
    let diff = await t(ctx, 'diff', await shot(ctx, main), await shot(ctx, work));
    check(diff.pctOver32 === 0, `worker colors differ from main-thread colors: ${JSON.stringify(diff)}`);
    const paren = doc.indexOf('f([') + 1;
    check((await t(ctx, 'bracketMatch', work, paren)) === doc.lastIndexOf(')'), 'worker bracket pair');
    check((await t(ctx, 'bracketMatch', work, doc.indexOf('"("') + 1)) === -2, 'a bracket in a string matched');
    // Opening a block comment recolors everything after it.
    for (const v of [main, work]) await t(ctx, 'edit', v, 0, 0, '/*');
    check(await t(ctx, 'lezerWorkerTokens', work), 'no tokens after the edit');
    await t(ctx, 'settle');
    diff = await t(ctx, 'diff', await shot(ctx, main), await shot(ctx, work));
    check(diff.pctOver32 === 0, `worker colors differ after an edit: ${JSON.stringify(diff)}`);
    const errs = await t(ctx, 'extLog');
    check(errs.errors.length === 0 && ctx.errors.length === 0, JSON.stringify([errs.errors, ctx.errors]));
    await ctx.context.close();
  },

  async textmateGoldens() {
    // §16: a TextMate grammar (Python) tokenized in the worker, with the light syntax theme.
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc: PY_SAMPLE, width: 560, height: 220, ext: ['sink', 'python', 'lightSyntax'] });
      check(await t(ctx, 'tmTokens', v, 0), 'no tokens from the TextMate worker');
      let err = await golden(ctx, `textmate-python-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      // Opening a triple-quoted string recolors the lines after it once the worker answers.
      const before = await shot(ctx, v);
      await t(ctx, 'edit', v, 0, 0, '"""');
      check(await t(ctx, 'tmTokens', v, 1), 'no tokens after the edit');
      const opened = await t(ctx, 'diff', before, await shot(ctx, v));
      check(opened.pctOver32 > 1, `opening a string changed too little: ${JSON.stringify(opened)}`);
      await t(ctx, 'edit', v, 0, 3, '');
      check(await t(ctx, 'tmTokens', v, 2), 'no tokens after undoing the edit');
      const diff = await t(ctx, 'diff', before, await shot(ctx, v));
      check(diff.pctOver32 === 0, `colors after undoing the string differ: ${JSON.stringify(diff)}`);
      check((await t(ctx, 'extLog')).errors.length === 0, 'exception sink saw errors');
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async pluginLifecycle() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'hello', ext: ['sink', 'probe', 'listener'] });
    let log = await t(ctx, 'extLog');
    check(log.plugin.filter((e: any[]) => e[0] === 'create').length === 1, `creates ${JSON.stringify(log.plugin)}`);
    // Three dispatches before one frame: three listener calls, one plugin update with all three.
    await t(ctx, 'dispatchMany', v, 3);
    log = await t(ctx, 'extLog');
    check(log.listener.length === 3 && log.listener.every((e: any[]) => e[0] === 1 && e[1] === true), `listener ${JSON.stringify(log.listener)}`);
    const ups = log.plugin.filter((e: any[]) => e[0] === 'update');
    check(ups.length === 1 && ups[0][1] === 3 && ups[0][2] === true, `plugin updates ${JSON.stringify(log.plugin)}`);
    await t(ctx, 'focus', v);
    await t(ctx, 'settle');
    log = await t(ctx, 'extLog');
    check(log.plugin.some((e: any[]) => e[0] === 'update' && e[5] === true), `no focusChanged update: ${JSON.stringify(log.plugin)}`);
    // Reconfiguring the plugin away destroys it.
    await t(ctx, 'setExt', v, ['sink']);
    log = await t(ctx, 'extLog');
    check(JSON.stringify(log.plugin) === '[["destroy"]]', `reconfigure: ${JSON.stringify(log.plugin)}`);
    // A dispatch from inside update is applied after the frame.
    await t(ctx, 'setExt', v, ['sink', 'probeDispatch']);
    await t(ctx, 'setSel', v, [[4]]);
    await t(ctx, 'edit', v, 8, 8, '!');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[0,0]]', 'deferred dispatch not applied');
    check((await t(ctx, 'text', v)) === 'xxxhello!', `text ${await t(ctx, 'text', v)}`);
    // A plugin that throws is reported to the exception sink and disabled; the editor keeps going.
    await t(ctx, 'extLog');
    await t(ctx, 'setExt', v, ['sink', 'probeThrows']);
    await t(ctx, 'edit', v, 0, 0, 'a');
    await t(ctx, 'edit', v, 0, 0, 'b');
    await t(ctx, 'edit', v, 0, 0, 'c');
    log = await t(ctx, 'extLog');
    check(log.errors.length === 1 && log.errors[0][0] === 'ViewPlugin.update', `sink ${JSON.stringify(log.errors)}`);
    // The first destroy is the replaced probeDispatch plugin, whose teardown runs on the next frame.
    const updated = log.plugin.findLastIndex((e: any[]) => e[0] === 'update');
    check(updated >= 0 && log.plugin.slice(updated).filter((e: any[]) => e[0] === 'destroy').length === 1, `throwing plugin not destroyed: ${JSON.stringify(log.plugin)}`);
    check(log.plugin.filter((e: any[]) => e[0] === 'update').length === 2, `updates after failure: ${JSON.stringify(log.plugin)}`);
    check((await t(ctx, 'text', v)).startsWith('cba'), 'edits stopped after the plugin failed');
    await t(ctx, 'setExt', v, ['probe']);
    await t(ctx, 'extLog');
    await t(ctx, 'destroy', v);
    log = await t(ctx, 'extLog');
    check(JSON.stringify(log.plugin) === '[["destroy"]]', `view.destroy: ${JSON.stringify(log.plugin)}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async domAndInputHandlers() {
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'abc def', ext: ['dom', 'autoClose', 'selectAll'] });
    let p = await t(ctx, 'pagePos', v, 2);
    await ctx.page.mouse.click(p.x, p.y);
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[2,2]]', 'click with an unhandled pointerdown');
    check((await t(ctx, 'extLog')).dom.includes('pointerdown'), 'domEventHandlers not called');
    // Handled: the core's selection gesture doesn't run.
    await ctx.page.evaluate(() => ((window as any).t.domConsume = true));
    p = await t(ctx, 'pagePos', v, 5);
    await ctx.page.mouse.click(p.x, p.y);
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[2,2]]', 'a handled pointerdown still moved the selection');
    await ctx.page.evaluate(() => ((window as any).t.domConsume = false));
    // inputHandler: '(' becomes '()' with the caret inside.
    await t(ctx, 'focus', v);
    await ctx.page.keyboard.type('(');
    await t(ctx, 'settle');
    check((await t(ctx, 'text', v)) === 'ab()c def', `inputHandler text ${await t(ctx, 'text', v)}`);
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[3,3]]', 'inputHandler selection');
    await ctx.page.keyboard.type('x');
    await t(ctx, 'settle');
    check((await t(ctx, 'text', v)) === 'ab(x)c def', 'other text goes to the default handler');
    // mouseSelectionStyle replaces the drag selection.
    p = await t(ctx, 'pagePos', v, 1);
    await ctx.page.keyboard.down('Control');
    await ctx.page.keyboard.down('Alt');
    await ctx.page.mouse.click(p.x, p.y);
    await ctx.page.keyboard.up('Alt');
    await ctx.page.keyboard.up('Control');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[0,10]]', `custom selection style: ${JSON.stringify((await t(ctx, 'sel', v)).ranges)}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async passExtras() {
    const ctx = await open(1);
    // setupDevice runs once per Device and pass id; disposeDevice when the last view lets go (§7.6.6).
    const a = await t(ctx, 'create', { doc: 'a', shared: true, ext: ['devicePass'] });
    const b = await t(ctx, 'create', { doc: 'b', shared: true, top: 250, ext: ['devicePass'] });
    let log = await t(ctx, 'extLog');
    check(log.deviceSetups === 1, `setupDevice ran ${log.deviceSetups}×`);
    await t(ctx, 'destroy', a);
    check((await t(ctx, 'extLog')).deviceDisposes === 0, 'disposeDevice while another view uses the pass');
    await t(ctx, 'destroy', b);
    check((await t(ctx, 'extLog')).deviceDisposes === 1, 'disposeDevice after the last view');
    // Without GPU passes: renderpassunsupported once, fallback2d on an overlay (§7.5.6).
    const c = await t(ctx, 'create', { doc: 'c', gpuPasses: false, ext: ['devicePass'] });
    await t(ctx, 'edit', c, 0, 0, 'x');
    await t(ctx, 'edit', c, 0, 0, 'y');
    log = await t(ctx, 'extLog');
    check(JSON.stringify(log.unsupported) === '["device-scoped"]', `renderpassunsupported ${JSON.stringify(log.unsupported)}`);
    check(log.fallback >= 3 && log.deviceSetups === 0, `fallback2d ran ${log.fallback}×, setupDevice ${log.deviceSetups}×`);
    check((await t(ctx, 'hasOverlay', c)) >= 2, 'no fallback overlay canvas');
    // autoDisable: a pass over its CPU allowance for 30 frames is turned off and reported.
    const d = await t(ctx, 'create', { doc: lines(2000), top: 250, ext: ['sink', 'slowPass'] });
    await t(ctx, 'scrollLoop', d, 40, 7);
    await t(ctx, 'settle');
    const info = await t(ctx, 'passInfo', d);
    log = await t(ctx, 'extLog');
    check(info.errors.slow?.includes('autoDisable'), `slow pass errors ${JSON.stringify(info.errors)}`);
    check(log.budget.includes('slow'), `budgetexceeded ids ${JSON.stringify(log.budget)}`);
    check(log.errors.some((e: string[]) => e[0] === 'pass:slow'), `exception sink ${JSON.stringify(log.errors)}`);
    check(ctx.errors.filter((e) => !e.includes("render pass 'slow' disabled")).length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async builtinGoldens() {
    // §8.9: active line, bracket matching, indent guides, occurrences and whitespace, at DPR 1 and 2.
    const doc = ['function f(a) {', '  if (a) {', '    return [a, a];', '', '  }', '\treturn a;', '}', 'let a = f(a)  '].join('\n');
    for (const dpr of [1, 2]) {
      const ctx = await open(dpr);
      const v = await t(ctx, 'create', { doc, width: 420, height: 180, ext: ['sink', 'lines', 'builtins'] });
      // One cursor right after `[`: the bracket pair and every `a` are highlighted, and its line is active.
      await t(ctx, 'setSel', v, [[doc.indexOf('[') + 1]]);
      const err = await golden(ctx, `builtins-dpr${dpr}`, await shot(ctx, v));
      check(!err, err);
      check((await t(ctx, 'extLog')).errors.length === 0, `exception sink: ${JSON.stringify((await t(ctx, 'extLog')).errors)}`);
      check(ctx.errors.length === 0, ctx.errors.join('\n'));
      await ctx.context.close();
    }
  },

  async folding() {
    // §8.9, §9.3: folds hide whole lines; rows, coordinates and hit testing skip them; edits map folds.
    const doc = ['function f(a) {', '  if (a) {', '    return 1;', '  }', '  return 2;', '}', 'f(1);', 'f(2);'].join('\n');
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc, width: 420, height: 180, ext: ['sink', 'lines', 'fold'] });
    await t(ctx, 'setSel', v, [[doc.indexOf('if')]]);
    check(await t(ctx, 'exec', v, 'fold.toggle'), 'fold.toggle failed');
    const info = (line: number) => ctx.page.evaluate(([k, l]) => (window as any).t.rowInfo(k, l), [v, line]);
    const at6 = await info(6);
    check(at6.row === 5, `line 6 at row ${at6.row}, want 5 (line 2 hidden)`);
    check(at6.back === 6 && Math.abs(at6.top - 5 * at6.lineH) < 0.01, `row mapping ${JSON.stringify(at6)}`);
    check((await info(2)).row === 2, 'a hidden line maps to the next visible row');
    const pos = await ctx.page.evaluate(([k, y]) => (window as any).t.posAt(k, 200, y), [v, 5.5 * at6.lineH]);
    check(pos === doc.indexOf('f(1);') + 5, `hit test below the fold gave ${pos}`);
    let err = await golden(ctx, 'fold-dpr1', await shot(ctx, v));
    check(!err, err);
    // An edit above the fold keeps it folded and moves it.
    await t(ctx, 'edit', v, 0, 0, '// x\n');
    check((await info(7)).row === 6, `after an edit above, line 7 at row ${(await info(7)).row}`);
    // A cursor moved into the hidden lines unfolds them.
    await t(ctx, 'setSel', v, [[doc.indexOf('return 1') + 10]]);
    check((await info(7)).row === 7, 'cursor inside the fold did not unfold it');
    check(await t(ctx, 'exec', v, 'fold.foldAll'), 'fold.foldAll failed');
    check((await info(7)).row === 3, `foldAll: line 7 at row ${(await info(7)).row}`);
    check(await t(ctx, 'exec', v, 'fold.unfoldAll'), 'fold.unfoldAll failed');
    check((await info(7)).row === 7, 'unfoldAll');
    check((await t(ctx, 'extLog')).errors.length === 0, `exception sink: ${JSON.stringify((await t(ctx, 'extLog')).errors)}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async closeBracketsTyping() {
    // §8.9: auto-close, type-over and Backspace inside a pair, through real key input.
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: '', ext: ['sink', 'closeBrackets'] });
    await t(ctx, 'focus', v);
    await ctx.page.keyboard.type('f(x');
    await t(ctx, 'settle');
    check((await t(ctx, 'text', v)) === 'f(x)', `auto-close typed ${JSON.stringify(await t(ctx, 'text', v))}`);
    await ctx.page.keyboard.type(')');
    await t(ctx, 'settle');
    check((await t(ctx, 'text', v)) === 'f(x)' && JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[4,4]]', 'type-over');
    await ctx.page.keyboard.type(' [');
    await ctx.page.keyboard.press('Backspace');
    await t(ctx, 'settle');
    check((await t(ctx, 'text', v)) === 'f(x) ', `Backspace in a pair left ${JSON.stringify(await t(ctx, 'text', v))}`);
    check((await t(ctx, 'extLog')).errors.length === 0, 'exception sink');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async searchPanel() {
    // §8.9 search: the panel opens above the text and takes focus, its input drives the query and
    // the match count, commands move through matches, and closing gives focus back to the editor.
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'alpha beta\nalpha gamma\nbeta alpha', width: 520, height: 200, ext: ['sink', 'lines', 'search'] });
    await t(ctx, 'focus', v);
    const before = await t(ctx, 'layout', v);
    check(await t(ctx, 'exec', v, 'search.openPanel'), 'search.openPanel failed');
    const panel = ctx.page.locator('.glyphpad-search');
    check((await panel.count()) === 1, 'no search panel');
    check(await t(ctx, 'context', v, 'searchPanelOpen'), 'searchPanelOpen is false');
    await ctx.page.keyboard.type('alpha');
    await t(ctx, 'settle');
    check(await t(ctx, 'context', v, 'searchInputFocus'), 'searchInputFocus is false while typing in the panel');
    check((await t(ctx, 'text', v)) === 'alpha beta\nalpha gamma\nbeta alpha', 'typing in the panel edited the document');
    const count = async (): Promise<string> => (await panel.locator('span').first().textContent()) ?? '';
    check((await count()) === '3 found', `count ${JSON.stringify(await count())}`);
    await t(ctx, 'exec', v, 'search.findNext');
    check(JSON.stringify((await t(ctx, 'sel', v)).ranges) === '[[0,5]]', `findNext selected ${JSON.stringify((await t(ctx, 'sel', v)).ranges)}`);
    check((await count()) === '1 of 3', `count ${JSON.stringify(await count())}`);
    // The panel takes height from the canvas, not from the page (the resize observer reports it).
    await ctx.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await t(ctx, 'settle');
    const after = await t(ctx, 'layout', v);
    check(after.height < before.height, `canvas height ${before.height} -> ${after.height}`);
    await panel.locator('input[name=replace]').fill('A');
    await panel.getByRole('button', { name: 'Replace All' }).click();
    await t(ctx, 'settle');
    check((await t(ctx, 'text', v)) === 'A beta\nA gamma\nbeta A', `replace all gave ${JSON.stringify(await t(ctx, 'text', v))}`);
    check(await t(ctx, 'exec', v, 'search.closePanel'), 'search.closePanel failed');
    check((await panel.count()) === 0, 'the panel stayed after closing');
    check((await t(ctx, 'input', v)).focused, 'closing the panel left the editor unfocused');
    await ctx.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await t(ctx, 'settle');
    const back = await t(ctx, 'layout', v);
    check(back.height === before.height, `canvas height after closing ${back.height}, want ${before.height}`);
    check((await t(ctx, 'extLog')).errors.length === 0, `exception sink: ${JSON.stringify((await t(ctx, 'extLog')).errors)}`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async hoverTooltips() {
    // §8.6: a resting pointer shows the hover tooltip under its word; leaving the editor hides it.
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'hello world\nsecond line', width: 400, height: 160, ext: ['sink', 'hover'] });
    const p = await t(ctx, 'pagePos', v, 7);
    await ctx.page.mouse.move(p.x, p.y);
    const tip = ctx.page.locator('.glyphpad-tooltip');
    await tip.waitFor({ timeout: 2000 });
    check((await tip.textContent()) === 'word: world', `tooltip ${JSON.stringify(await tip.textContent())}`);
    const box = (await tip.boundingBox())!;
    check(box.y > p.y && box.y - p.y < 30 && Math.abs(box.x - (p.x - 2)) < 12, `tooltip at ${JSON.stringify(box)}, pointer ${JSON.stringify(p)}`);
    await ctx.page.mouse.move(p.x, p.y + 300);
    await tip.waitFor({ state: 'detached', timeout: 2000 });
    check((await t(ctx, 'extLog')).errors.length === 0, 'exception sink');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async accessibility() {
    // §15: the input's roles, the live region for cursor counts, jumps and undo, and forced colors.
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: 'one two one\nthree one', width: 400, height: 120, ext: ['search', 'announce'] });
    const ta = ctx.page.locator('textarea.glyphpad-input');
    check((await ta.getAttribute('role')) === 'textbox' && (await ta.getAttribute('aria-roledescription')) === 'code editor', 'textarea roles');
    const region = ctx.page.locator('.glyphpad-announce');
    check((await region.getAttribute('aria-live')) === 'polite', 'no polite live region');
    const said = async (want: string): Promise<void> => {
      await ctx.page.waitForFunction((w) => document.querySelector('.glyphpad-announce')?.textContent === w, want, { timeout: 2000 }).catch(() => undefined);
      check((await region.textContent()) === want, `announced ${JSON.stringify(await region.textContent())}, want ${JSON.stringify(want)}`);
    };
    await t(ctx, 'setSel', v, [[0], [8], [18]]);
    await said('3 cursors');
    await t(ctx, 'setSel', v, [[0]]);
    await said('One cursor');
    await ctx.page.evaluate(() => (window as any).t.searchFor(0, 'three'));
    await t(ctx, 'exec', v, 'search.findNext');
    await said('Line 2, column 1: three one');
    await t(ctx, 'edit', v, 0, 3, 'ONE');
    await t(ctx, 'exec', v, 'editor.undo');
    await said('Undo');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async zoom() {
    // §9.5 zoom: the zoom commands and Ctrl-wheel change the font size, keep the top line, and reset.
    const ctx = await open(1);
    const v = await t(ctx, 'create', { doc: lines(500), width: 500, height: 300, ext: ['lines'] });
    await t(ctx, 'scrollTo', v, 20 * (await ctx.page.evaluate(() => (window as any).t.lineHeight(0))), 0);
    const before = await ctx.page.evaluate(() => (window as any).t.zoomInfo(0));
    check(await t(ctx, 'exec', v, 'editor.zoomIn'), 'zoomIn failed');
    await t(ctx, 'exec', v, 'editor.zoomIn');
    const bigger = await ctx.page.evaluate(() => (window as any).t.zoomInfo(0));
    check(bigger.size === before.size + 2 && bigger.lineH > before.lineH, `zoomIn: ${JSON.stringify([before, bigger])}`);
    check(bigger.topLine === before.topLine, `zoom moved the top line: ${JSON.stringify([before, bigger])}`);
    await t(ctx, 'exec', v, 'editor.zoomReset');
    const reset = await ctx.page.evaluate(() => (window as any).t.zoomInfo(0));
    check(reset.size === before.size && reset.lineH === before.lineH, `zoomReset: ${JSON.stringify(reset)}`);
    // Ctrl-wheel zooms only with `wheel.zoom`: a view without it leaves the event to the page.
    const wheel = (i: number) => ctx.page.evaluate((k) => (window as any).t.ctrlWheel(k, -100), i);
    check((await wheel(v)) === false && (await ctx.page.evaluate(() => (window as any).t.zoomInfo(0))).size === before.size, 'Ctrl-wheel zoomed without wheel.zoom');
    const z = await t(ctx, 'create', { doc: 'zoom', width: 300, height: 100, wheelZoom: true });
    check((await wheel(z)) === true, 'Ctrl-wheel with wheel.zoom was not prevented');
    check((await ctx.page.evaluate((k) => (window as any).t.zoomInfo(k), z)).size === before.size + 2, 'Ctrl-wheel -100 px did not zoom in two steps');
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async zeroAllocBuiltins() {
    // MEM-2 for the built-ins that draw: scrolling with all of them on, a cursor in a word and a bracket.
    const ctx = await open(1);
    await t(ctx, 'setClock', false);
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, spy: false, ext: ['lines', 'builtins'] });
    await t(ctx, 'focus', v);
    await t(ctx, 'setSel', v, [[100], [40_000]]);
    const cdp: CDPSession = await ctx.context.newCDPSession(ctx.page);
    await t(ctx, 'scrollLoop', v, 1500, 37);
    await t(ctx, 'optimizeAll', v);
    await t(ctx, 'scrollLoop', v, 300, 37);
    const bundles = ['index', 'gutter', 'active-line', 'brackets', 'indent-guides', 'occurrences', 'whitespace'].map((n) => `/packages/core/dist/${n}.bench.js`);
    const best = await sampleAllocations(cdp, ctx, v, bundles);
    await t(ctx, 'setClock', true);
    check(best < ALLOC_BUDGET, `scrolling with the built-ins allocated ${best} B in the bundles in the best window`);
    check(ctx.errors.length === 0, ctx.errors.join('\n'));
    await ctx.context.close();
  },

  async zeroAllocExtensions() {
    // MEM-2 with the extension API in use: gutters, decorations, a render layer, a plugin and a listener.
    const ctx = await open(1);
    await t(ctx, 'setClock', false);
    const v = await t(ctx, 'create', { doc: lines(20_000), width: 800, height: 600, spy: false, ext: ['lines', 'breakpoints', 'decos', 'layer', 'counter'] });
    await t(ctx, 'focus', v);
    await t(ctx, 'setSel', v, [[100, 5000], [40_000]]);
    const cdp: CDPSession = await ctx.context.newCDPSession(ctx.page);
    await t(ctx, 'scrollLoop', v, 1500, 37);
    await t(ctx, 'optimizeAll', v);
    await t(ctx, 'scrollLoop', v, 300, 37);
    await t(ctx, 'extLog');
    const best = await sampleAllocations(cdp, ctx, v, ['/packages/core/dist/index.bench.js', '/packages/core/dist/gutter.bench.js']);
    await t(ctx, 'setClock', true);
    check(best < ALLOC_BUDGET, `scrolling with extensions allocated ${best} B in the bundles in the best window`);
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
  if (ONLY && !ONLY.split(',').includes(name)) continue;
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
