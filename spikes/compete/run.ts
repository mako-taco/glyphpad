// Competitor comparison (benchmark plan §8): glyphpad vs CodeMirror 6, Monaco and Ace on the same
// generated JavaScript document, with each editor's own JS highlighting and a dark theme.
//
// Usage: pnpm spike:compete [-- --runs=3] [-- --sizes=1,10] [-- --only=glyphpad,ace] [-- --headed]
//
// Scenarios, run at 1× and 4× CPU throttling (§4.8) on Google Chrome:
//   load    create the editor with the document, time to the first painted frame (1× only)
//   scroll  300 wheel events of 100 px, one every 16 ms, from the top (steady wheel scroll)
//   jump    a new random scroll position every frame for 120 frames (scrollbar drags, go-to-line)
//   type    200 characters at 30 ms intervals at the end of a line in the middle of the document
// Metrics are the shared ones from §8: rAF frame intervals, main-thread busy time (CDP Performance
// TaskDuration), long animation frames, keydown-to-next-paint latency, JS heap after GC, DOM nodes.
import { build } from 'esbuild';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execSync } from 'node:child_process';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { report } from './report.js';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const RUNS = Number(arg('runs') ?? 3);
const SIZES_MB = (arg('sizes') ?? '1,10').split(',').map(Number);
const THROTTLES = (arg('throttle') ?? '1,4').split(',').map(Number);
const HEADED = process.argv.includes('--headed');
const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const outDir = join(here, 'out');
const webDir = join(outDir, 'web');
mkdirSync(webDir, { recursive: true });

interface EditorConfig {
  id: string;
  page: string;
  query?: string;
}
const ALL: EditorConfig[] = [
  { id: 'glyphpad', page: 'glyphpad' },
  { id: 'glyphpad-worker', page: 'glyphpad', query: 'worker' },
  { id: 'codemirror6', page: 'codemirror' },
  { id: 'monaco', page: 'monaco' },
  { id: 'monaco-tuned', page: 'monaco', query: 'tuned' },
  { id: 'ace', page: 'ace' },
];
const only = arg('only')?.split(',');
const EDITORS = only ? ALL.filter((e) => only.includes(e.id)) : ALL;

// --- Build -------------------------------------------------------------------------------------------
const core = (sub: string): string => resolve(root, 'packages/core/src', `${sub}.ts`);
await build({
  entryPoints: ['glyphpad', 'lezer.worker', 'codemirror', 'monaco', 'ace'].map((p) => join(here, 'pages', `${p}.ts`)),
  outdir: webDir,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: !process.argv.includes('--no-minify'), // unminified for readable CPU profiles
  sourcemap: true,
  define: { __DEV__: 'false', __BENCH__: 'false' },
  loader: { '.ttf': 'file' },
  plugins: [
    {
      name: 'aliases',
      setup(b) {
        b.onResolve({ filter: /^glyphpad(\/.*)?$/ }, (a) => ({ path: core(a.path === 'glyphpad' ? 'index' : a.path.slice('glyphpad/'.length)) }));
        b.onResolve({ filter: /^@demo\/docs$/ }, () => ({ path: resolve(root, 'apps/demo/src/docs.ts') }));
      },
    },
  ],
  legalComments: 'none',
  logLevel: 'warning',
});
await build({
  entryPoints: [join(here, '../node_modules/monaco-editor/esm/vs/editor/editor.worker.js')],
  outfile: join(webDir, 'editor.worker.js'),
  bundle: true,
  format: 'iife',
  minify: true,
  logLevel: 'warning',
});

// --- Static server -----------------------------------------------------------------------------------
const MIME: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json' };
const fontsDir = resolve(root, 'apps/demo/public/fonts');
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  const url = new URL(req.url ?? '/', 'http://x');
  const m = /^\/(\w+)\.html$/.exec(url.pathname);
  if (m) {
    const css = existsSync(join(webDir, `${m[1]}.css`)) ? `<link rel="stylesheet" href="/${m[1]}.css">` : '';
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html><head><meta charset="utf-8">${css}</head><body><script type="module" src="/${m[1]}.js"></script></body></html>`);
    return;
  }
  const path = url.pathname.startsWith('/fonts/') ? normalize(join(fontsDir, url.pathname.slice(7))) : normalize(join(webDir, decodeURIComponent(url.pathname)));
  if (!(path.startsWith(webDir) || path.startsWith(fontsDir)) || !existsSync(path) || statSync(path).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'application/octet-stream' });
  createReadStream(path).pipe(res);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
if (process.argv.includes('--serve')) {
  // Pages for manual profiling: <origin>/glyphpad.html, then `await bench.mount(10 << 20)` in DevTools.
  console.log(`serving ${origin}/{glyphpad,codemirror,monaco,ace}.html`);
  await new Promise(() => {});
}

// --- Stats -------------------------------------------------------------------------------------------
const pct = (xs: number[], p: number): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] as number;
};
const median = (xs: number[]): number => pct(xs, 50);
const intervals = (ts: number[]): number[] => ts.slice(1).map((t, i) => t - (ts[i] as number));

interface Recording {
  start: number;
  rafs: number[];
  keyTimes: number[];
  latencies: number[];
  loafs: { start: number; duration: number; blockingDuration: number }[];
  scroll: number[];
}
interface Window {
  frames: number;
  frameP50: number;
  frameP95: number;
  frameP99: number;
  frameMax: number;
  dropped: number;
  busyPct: number;
  busyMsPerFrame: number;
  cpuMsPerFrame: number;
  loafs: number;
  blockingMs: number;
}
const bench = <T>(page: Page, fn: string, ...args: unknown[]): Promise<T> => page.evaluate(([f, a]) => (window as any).bench[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

interface TraceEvent {
  name: string;
  cat: string;
  ph: string;
  ts: number;
  dur?: number;
  tdur?: number;
  pid: number;
  tid: number;
  id2?: { local?: string };
  args?: { name?: string; event_latency?: { event_type?: string } };
}

/**
 * CPU time (ms) from top-level tasks: the page's main thread, and all threads of the page's renderer
 * and the GPU process together. DOM editors rasterize text off the main thread and canvas editors
 * draw in the GPU process, so the total is the fairer cost; the main thread is what blocks input.
 */
function cpuFromTrace(events: TraceEvent[]): { mainMs: number; totalMs: number } {
  const threadName = new Map<string, string>();
  const procName = new Map<number, string>();
  for (const e of events) {
    if (e.ph !== 'M') continue;
    if (e.name === 'thread_name') threadName.set(`${e.pid}:${e.tid}`, e.args?.name ?? '');
    if (e.name === 'process_name') procName.set(e.pid, e.args?.name ?? '');
  }
  const perThread = new Map<string, number>();
  const lastEnd = new Map<string, number>();
  for (const e of events.filter((x) => x.ph === 'X' && x.cat.includes('toplevel')).sort((a, b) => a.ts - b.ts)) {
    const key = `${e.pid}:${e.tid}`;
    if (e.ts < (lastEnd.get(key) ?? 0)) continue; // nested top-level slice
    lastEnd.set(key, e.ts + (e.dur ?? 0));
    perThread.set(key, (perThread.get(key) ?? 0) + (e.tdur ?? e.dur ?? 0) / 1000);
  }
  let main = '';
  for (const [k, ms] of perThread) if (threadName.get(k) === 'CrRendererMain' && ms > (perThread.get(main) ?? -1)) main = k;
  const rendererPid = Number(main.split(':')[0]);
  let totalMs = 0;
  for (const [k, ms] of perThread) {
    const pid = Number(k.split(':')[0]);
    if (pid === rendererPid || procName.get(pid) === 'GPU Process') totalMs += ms;
  }
  return { mainMs: perThread.get(main) ?? 0, totalMs };
}

/** Input-to-presentation latencies (ms) of one event type from Chrome's EventLatency trace slices. */
function eventLatencies(events: TraceEvent[], types: string[]): number[] {
  const open = new Map<string, { ts: number; type: string }[]>();
  const out: number[] = [];
  for (const e of events.filter((x) => x.name === 'EventLatency').sort((a, b) => a.ts - b.ts)) {
    const id = e.id2?.local ?? '';
    const stack = open.get(id) ?? [];
    open.set(id, stack);
    if (e.ph === 'b') stack.push({ ts: e.ts, type: e.args?.event_latency?.event_type ?? '' });
    else if (e.ph === 'e') {
      const b = stack.shift();
      if (b && types.includes(b.type)) out.push((e.ts - b.ts) / 1000);
    }
  }
  return out;
}

async function measure(page: Page, body: () => Promise<void>, refresh: number, latencyTypes: string[] = []): Promise<{ w: Window; r: Recording; lat: number[] }> {
  await browser.startTracing(page, { categories: ['benchmark', 'cc', 'input', 'latencyInfo', 'toplevel', '__metadata'] });
  const w0 = Date.now();
  await bench(page, 'start');
  await body();
  const r = await bench<Recording>(page, 'stop');
  const wall = Date.now() - w0;
  const events = (JSON.parse((await browser.stopTracing()).toString()) as { traceEvents: TraceEvent[] }).traceEvents;
  const cpu = cpuFromTrace(events);
  const busy = cpu.mainMs;
  const lat = eventLatencies(events, latencyTypes);
  const iv = intervals(r.rafs);
  return {
    r,
    lat,
    w: {
      frames: r.rafs.length,
      frameP50: median(iv),
      frameP95: pct(iv, 95),
      frameP99: pct(iv, 99),
      frameMax: Math.max(...iv),
      dropped: iv.filter((d) => d > refresh * 1.5).length,
      busyPct: (100 * busy) / wall,
      busyMsPerFrame: busy / Math.max(1, r.rafs.length),
      cpuMsPerFrame: cpu.totalMs / Math.max(1, r.rafs.length),
      loafs: r.loafs.length,
      blockingMs: r.loafs.reduce((s, l) => s + l.blockingDuration, 0),
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- Runs --------------------------------------------------------------------------------------------
const browser = await chromium.launch({ channel: 'chrome', headless: !HEADED, args: ['--ignore-gpu-blocklist', '--enable-features=LongAnimationFrameTiming'] });
const machine = {
  chrome: browser.version(),
  cpu: execSync('sysctl -n machdep.cpu.brand_string').toString().trim(),
  memGB: Number(execSync('sysctl -n hw.memsize')) / 2 ** 30,
  macos: execSync('sw_vers -productVersion').toString().trim(),
  headed: HEADED,
  gpu: '',
};
const results: Record<string, unknown>[] = [];

async function runOnce(ed: EditorConfig, mb: number, run: number): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${origin}/${ed.page}.html${ed.query ? `?${ed.query}` : ''}`);
  await page.waitForFunction(() => (window as any).bench !== undefined);
  const cdp = await context.newCDPSession(page);
  if (!machine.gpu) machine.gpu = await bench<string>(page, 'webgl');

  const load = await bench<{ mountMs: number; firstPaintMs: number; lines: number; length: number }>(page, 'mount', mb * 1024 * 1024);
  await sleep(3000); // background parsing and tokenizing settle
  await cdp.send('HeapProfiler.collectGarbage');
  const heap = (await cdp.send('Runtime.getHeapUsage')) as { usedSize: number };
  const domNodes = await bench<number>(page, 'domNodes');
  if (run === 0) {
    // Mid-document screenshot, to check highlighting, font and theme by eye.
    await bench(page, 'cursorAtLineEnd', Math.floor(load.lines / 2));
    await sleep(5000);
    await page.screenshot({ path: join(outDir, `${ed.id}-${mb}mb.png`) });
  }
  // Display refresh interval from an idle second.
  const idle = await measure(page, () => sleep(1000), 16.7);
  const refresh = idle.w.frameP50;
  const rect = await bench<{ x: number; y: number; w: number; h: number }>(page, 'rect');
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;

  // Warm-up (JIT, glyph atlases, caches): an unmeasured scroll and a few keystrokes.
  await bench(page, 'scrollSteady', 120, 100);
  await bench(page, 'cursorAtLineEnd', Math.floor(load.lines / 2) + 3);
  await sleep(5000); // background highlighting reaches the typing position (CM6 needs a few seconds at 10 MB)
  await page.keyboard.type('warm up ', { delay: 30 });

  const row: Record<string, unknown> = { editor: ed.id, mb, run, lines: load.lines, load, heapMB: heap.usedSize / 2 ** 20, domNodes, refresh, errors };
  for (const rate of THROTTLES) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    // scroll: programmatic, 100 px per frame from the top (identical work for every editor)
    await bench(page, 'cursorAtLineEnd', 0);
    await sleep(300);
    let scrolled = 0;
    const scroll = await measure(page, async () => void (scrolled = await bench<number>(page, 'scrollSteady', 300, 100)), refresh);
    // wheel: 300 wheel events of deltaY 100, one every 16 ms, through the real input pipeline
    await bench(page, 'cursorAtLineEnd', 0);
    await sleep(300);
    const from = await bench<number>(page, 'scrollTop');
    await page.mouse.move(cx, cy);
    const wheel = await measure(
      page,
      async () => {
        for (let i = 0; i < 300; i++) {
          const t = Date.now();
          await page.mouse.wheel(0, 100);
          await sleep(Math.max(0, 16 - (Date.now() - t)));
        }
      },
      refresh,
      ['MOUSE_WHEEL', 'GESTURE_SCROLL_UPDATE', 'FIRST_GESTURE_SCROLL_UPDATE', 'GESTURE_SCROLL_BEGIN'],
    );
    const wheeled = (await bench<number>(page, 'scrollTop')) - from;
    // jump
    const jump = await measure(page, () => bench(page, 'jumps', 120, 7 + run), refresh);
    // type
    const line = Math.floor(load.lines / 2) + 3; // inside a class body
    await bench(page, 'cursorAtLineEnd', line);
    await sleep(1000);
    const len0 = await bench<number>(page, 'docLength');
    const text = 'abcdefghij klmnopqrs '.repeat(10).slice(0, 200);
    const type = await measure(page, () => page.keyboard.type(text, { delay: 30 }), refresh, ['KEY_PRESSED']);
    const typed = (await bench<number>(page, 'docLength')) - len0;
    // undo the typing so later throttle rates see the same document
    for (let i = 0; i < 3 && (await bench<number>(page, 'docLength')) !== len0; i++) await page.keyboard.press('ControlOrMeta+z');
    const lat = (xs: number[]) => ({ latP50: median(xs), latP95: pct(xs, 95), latMax: Math.max(...xs), latN: xs.length });
    row[`x${rate}`] = {
      scroll: { ...scroll.w, scrolledPx: scrolled },
      wheel: { ...wheel.w, scrolledPx: wheeled, ...lat(wheel.lat) },
      jump: jump.w,
      type: { ...type.w, typed, ...lat(type.lat), probeP50: median(type.r.latencies), probeP95: pct(type.r.latencies, 95) },
    };
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  results.push(row);
  const x1 = row.x1 as any;
  const x4 = row[`x${THROTTLES.at(-1)}`] as any;
  console.log(
    `${ed.id.padEnd(17)} ${String(mb).padStart(3)} MB run ${run}: load ${load.firstPaintMs.toFixed(0)} ms, heap ${(row.heapMB as number).toFixed(0)} MB, ` +
      `scroll ${x1.scroll.busyMsPerFrame.toFixed(1)}/${x4.scroll.busyMsPerFrame.toFixed(1)} main ms/frame (cpu ${x1.scroll.cpuMsPerFrame.toFixed(1)}/${x4.scroll.cpuMsPerFrame.toFixed(1)}), type ${x1.type.busyMsPerFrame.toFixed(1)}/${x4.type.busyMsPerFrame.toFixed(1)} main ms/frame, ` +
      `jump p95 ${x1.jump.frameP95.toFixed(1)}/${x4.jump.frameP95.toFixed(1)}, type lat p95 ${x1.type.latP95.toFixed(1)}/${x4.type.latP95.toFixed(1)} ms (typed ${x1.type.typed})` +
      (errors.length ? ` ERRORS: ${errors.slice(0, 2).join(' | ')}` : ''),
  );
  await context.close();
}

for (const mb of SIZES_MB) for (let run = 0; run < RUNS; run++) for (const ed of EDITORS) await runOnce(ed, mb, run);
await browser.close();
server.close();

const versions = Object.fromEntries(
  ['@codemirror/view', '@codemirror/state', '@codemirror/language', '@codemirror/lang-javascript', 'monaco-editor', 'ace-builds'].map((p) => [p, (JSON.parse(readFileSync(join(here, '..', 'node_modules', p, 'package.json'), 'utf8')) as { version: string }).version]),
);
writeFileSync(join(outDir, 'results.json'), JSON.stringify({ machine, versions, runs: RUNS, throttles: THROTTLES, results }, null, 2));
console.log(report());
console.log(`\n${JSON.stringify(machine)}\n${JSON.stringify(versions)}\nwrote ${join(outDir, 'results.json')}`);
