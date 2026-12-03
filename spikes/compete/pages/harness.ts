// In-page side of the competitor comparison (benchmark plan §8). Each editor page implements
// `Adapter` and calls `install`; the driver (../run.ts) calls `window.bench.*` through Playwright.
// Every metric here is measured the same way for every editor: no editor-specific stats.
import { largeScript } from '@demo/docs';

export interface Adapter {
  name: string;
  /** Creates the editor in `parent` with `doc`, JavaScript highlighting and a dark theme. */
  mount(parent: HTMLElement, doc: string): void | Promise<void>;
  scrollTop(): number;
  maxScrollTop(): number;
  setScrollTop(px: number): void;
  /** Moves the (single) cursor to the end of a 0-based line, scrolls it into view and focuses. */
  cursorAtLineEnd(line: number): void;
  docLength(): number;
}

export const FONT_FAMILY = 'JetBrains Mono';
export const FONT_SIZE = 14;
export const LINE_HEIGHT = 20;

interface Recording {
  start: number;
  rafs: number[];
  keyTimes: number[];
  latencies: number[];
  loafs: { start: number; duration: number; blockingDuration: number }[];
  scroll: number[];
}

let rec: Recording | null = null;
let loafObserver: PerformanceObserver | null = null;
const raf = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
/** Resolves after the next frame is produced: a task queued from rAF runs after that frame's paint. */
const afterPaint = (): Promise<number> =>
  new Promise((r) =>
    requestAnimationFrame(() => {
      const ch = new MessageChannel();
      ch.port1.addEventListener('message', () => r(performance.now()), { once: true });
      ch.port1.start();
      ch.port2.postMessage(0);
    }),
  );

function onKeydown(e: KeyboardEvent): void {
  const r = rec;
  if (!r) return;
  const ts = e.timeStamp;
  r.keyTimes.push(ts - r.start);
  void afterPaint().then((t) => r.latencies.push(t - ts));
}

function frameLoop(): void {
  const r = rec;
  if (!r) return;
  requestAnimationFrame((t) => {
    if (rec !== r) return;
    r.rafs.push(t);
    r.scroll.push(adapter.scrollTop());
    frameLoop();
  });
}

let adapter: Adapter;
let host: HTMLElement;

async function loadFonts(): Promise<void> {
  const faces: [string, string, string][] = [
    ['Regular', '400', 'normal'],
    ['Bold', '700', 'normal'],
    ['Italic', '400', 'italic'],
    ['BoldItalic', '700', 'italic'],
  ];
  const loaded = await Promise.all(faces.map(([file, weight, style]) => new FontFace(FONT_FAMILY, `url(/fonts/JetBrainsMono-${file}.woff2)`, { weight, style }).load()));
  for (const f of loaded) document.fonts.add(f);
}

const api = {
  name: '',
  async mount(bytes: number): Promise<{ mountMs: number; firstPaintMs: number; lines: number; length: number }> {
    await loadFonts();
    const doc = largeScript(bytes);
    await afterPaint();
    const t0 = performance.now();
    await adapter.mount(host, doc);
    const mountMs = performance.now() - t0;
    await afterPaint();
    const firstPaintMs = performance.now() - t0;
    let lines = 1;
    for (let i = doc.indexOf('\n'); i >= 0; i = doc.indexOf('\n', i + 1)) lines++;
    return { mountMs, firstPaintMs, lines, length: adapter.docLength() };
  },
  rect(): { x: number; y: number; w: number; h: number } {
    const r = host.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  },
  start(): void {
    rec = { start: performance.now(), rafs: [], keyTimes: [], latencies: [], loafs: [], scroll: [] };
    const r = rec;
    loafObserver?.disconnect();
    loafObserver = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { blockingDuration: number })[]) r.loafs.push({ start: e.startTime, duration: e.duration, blockingDuration: e.blockingDuration });
    });
    try {
      loafObserver.observe({ type: 'long-animation-frame' });
    } catch {
      // Long Animation Frames need Chrome 123+.
    }
    frameLoop();
  },
  async stop(): Promise<Recording> {
    // Let pending latency probes land.
    await afterPaint();
    await afterPaint();
    const r = rec as Recording;
    rec = null;
    loafObserver?.disconnect();
    return r;
  },
  /** Scroll-jump scenario: a new random scroll position every frame, `n` frames. */
  async jumps(n: number, seed: number): Promise<void> {
    let s = seed >>> 0;
    const rand = (): number => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const max = adapter.maxScrollTop();
    for (let i = 0; i < n; i++) {
      adapter.setScrollTop(Math.floor(rand() * max));
      await raf();
    }
  },
  /** Steady scroll: `px` further down every frame for `n` frames, from the current position. */
  async scrollSteady(n: number, px: number): Promise<number> {
    const from = adapter.scrollTop();
    for (let i = 1; i <= n; i++) {
      adapter.setScrollTop(from + i * px);
      await raf();
    }
    return adapter.scrollTop() - from;
  },
  cursorAtLineEnd(line: number): void {
    adapter.cursorAtLineEnd(line);
  },
  scrollTop(): number {
    return adapter.scrollTop();
  },
  docLength(): number {
    return adapter.docLength();
  },
  domNodes(): number {
    return document.getElementsByTagName('*').length;
  },
  webgl(): string {
    const gl = document.createElement('canvas').getContext('webgl2');
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    return gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'none';
  },
};

export function install(a: Adapter): void {
  adapter = a;
  api.name = a.name;
  document.body.style.cssText = 'margin:0;background:#1e1e1e;overflow:hidden';
  // glyphpad draws without ligatures; turn them off for the DOM editors too.
  const style = document.createElement('style');
  style.textContent = '#editor, #editor * { font-variant-ligatures: none !important; }';
  document.head.appendChild(style);
  host = document.createElement('div');
  host.id = 'editor';
  host.style.cssText = 'position:absolute;inset:0';
  document.body.appendChild(host);
  window.addEventListener('keydown', onKeydown, true);
  (window as unknown as { bench: typeof api }).bench = api;
}
