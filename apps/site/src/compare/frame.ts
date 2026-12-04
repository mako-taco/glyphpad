// The in-iframe side of the live comparison on the landing page. Each editor page (glyphpad.ts,
// codemirror.ts, monaco.ts) implements `Adapter` and calls `install`. The parent page (compare.ts)
// drives every frame the same way over postMessage, one editor at a time, so the measurements in
// one pane don't steal frames from another. The document is the benchmark's: `largeScript`, the
// generated JavaScript from spikes/compete (apps/demo/src/docs.ts).
import { largeScript } from '@demo/docs';

export interface Adapter {
  /** Creates the editor in `parent` with `doc`, JavaScript highlighting and a dark theme. */
  mount(parent: HTMLElement, doc: string): void | Promise<void>;
  maxScrollTop(): number;
  setScrollTop(px: number): void;
}

export const FONT_FAMILY = 'JetBrains Mono';
export const FONT_SIZE = 13;
export const LINE_HEIGHT = 19;

/** Messages from the parent page. */
export type Command = { cmd: 'mount'; mb: number } | { cmd: 'jump'; frames: number };
/** Messages to the parent page. */
export type Report =
  | { type: 'ready' }
  | { type: 'mounted'; loadMs: number; lines: number; nodes: number; heapMB: number | null }
  | { type: 'jumped'; frames: number; dropped: number; p95: number }
  | { type: 'live'; dropped: number };

const raf = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
/** Resolves after the next frame is presented: a task queued from rAF runs after that frame's paint. */
const afterPaint = (): Promise<number> =>
  new Promise((r) =>
    requestAnimationFrame(() => {
      const ch = new MessageChannel();
      ch.port1.addEventListener('message', () => r(performance.now()), { once: true });
      ch.port1.start();
      ch.port2.postMessage(0);
    }),
  );

const post = (m: Report): void => parent.postMessage({ glyphpadCompare: true, ...m }, location.origin);

async function loadFonts(): Promise<void> {
  const faces: [string, string, string][] = [
    ['Regular', '400', 'normal'],
    ['Bold', '700', 'normal'],
    ['Italic', '400', 'italic'],
  ];
  const loaded = await Promise.all(faces.map(([file, weight, style]) => new FontFace(FONT_FAMILY, `url(${new URL(`../fonts/JetBrainsMono-${file}.woff2`, location.href)})`, { weight, style }).load()));
  for (const f of loaded) document.fonts.add(f);
}

/** The display's frame interval, from the smallest rAF intervals over a few frames. */
async function framePeriod(): Promise<number> {
  const ts: number[] = [];
  for (let i = 0; i < 20; i++) ts.push(await raf());
  const d = ts.slice(1).map((t, i) => t - (ts[i] as number)).sort((a, b) => a - b);
  return d[Math.floor(d.length / 4)] ?? 16.7;
}

export function install(adapter: Adapter): void {
  document.body.style.cssText = 'margin:0;background:#1e1e1e;overflow:hidden';
  // glyphpad draws without ligatures; turn them off for the DOM editors too.
  const style = document.createElement('style');
  style.textContent = '#editor, #editor * { font-variant-ligatures: none !important; }';
  document.head.appendChild(style);
  const host = document.createElement('div');
  host.id = 'editor';
  host.style.cssText = 'position:absolute;inset:0';
  document.body.appendChild(host);

  let period = 16.7;
  let busy = false;
  let mounted = false;

  // Live meter: frames that took over 1.5 display intervals in the last 5 s, counted only while
  // this pane is being used. The three panes share the page's main thread, so when one editor is
  // busy every pane's frames are late; without this, scrolling one editor would charge its dropped
  // frames to the other two.
  const drops: number[] = [];
  let last = 0;
  let lastInput = -Infinity;
  const touched = (): void => {
    lastInput = performance.now();
  };
  for (const type of ['wheel', 'pointerdown', 'pointermove', 'keydown', 'scroll', 'touchmove'] as const) {
    addEventListener(type, (e) => {
      if (type !== 'pointermove' || (e as PointerEvent).buttons) touched();
    }, { capture: true, passive: true });
  }
  const meter = (t: number): void => {
    if (last && !busy && t - last > period * 1.5 && t - last < 1000 && t - lastInput < 500) drops.push(t);
    last = t;
    requestAnimationFrame(meter);
  };
  setInterval(() => {
    const now = performance.now();
    while (drops.length && (drops[0] as number) < now - 5000) drops.shift();
    if (mounted && !busy) post({ type: 'live', dropped: drops.length });
  }, 500);

  addEventListener('message', async (e: MessageEvent<Command>) => {
    if (e.origin !== location.origin) return;
    const m = e.data;
    if (m.cmd === 'mount' && !mounted) {
      busy = true;
      await loadFonts();
      period = await framePeriod();
      const doc = largeScript(m.mb << 20);
      let lines = 1;
      for (let i = doc.indexOf('\n'); i >= 0; i = doc.indexOf('\n', i + 1)) lines++;
      await afterPaint();
      const t0 = performance.now();
      await adapter.mount(host, doc);
      await afterPaint();
      const loadMs = performance.now() - t0;
      mounted = true;
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      post({ type: 'mounted', loadMs, lines, nodes: document.getElementsByTagName('*').length, heapMB: mem ? mem.usedJSHeapSize / 2 ** 20 : null });
      busy = false;
      requestAnimationFrame(meter);
    } else if (m.cmd === 'jump' && mounted) {
      // A new random scroll position every frame: a scrollbar drag or go-to-line across the file.
      busy = true;
      let seed = 12345;
      const rand = (): number => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
      const max = adapter.maxScrollTop();
      const ts: number[] = [await raf()];
      for (let i = 0; i < m.frames; i++) {
        adapter.setScrollTop(Math.floor(rand() * max));
        ts.push(await raf());
      }
      const d = ts.slice(1).map((t, i) => t - (ts[i] as number));
      const sorted = [...d].sort((a, b) => a - b);
      post({ type: 'jumped', frames: m.frames, dropped: d.filter((x) => x > period * 1.5).length, p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0 });
      last = 0;
      busy = false;
    }
  });
  post({ type: 'ready' });
}
