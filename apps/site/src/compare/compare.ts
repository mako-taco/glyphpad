// The landing page's live comparison: one iframe per editor (compare/<id>.html), each loading the
// same benchmark file. Editors load and run tests one at a time so they don't compete for frames.
import type { Command, Report } from './frame.js';

interface Pane {
  id: string;
  frame: HTMLIFrameElement;
  stats: HTMLElement;
  ready: Promise<void>;
  wait: (type: Report['type']) => Promise<Report>;
}

const root = document.getElementById('compare') as HTMLElement;
const sizeSel = root.querySelector<HTMLSelectElement>('[data-size]') as HTMLSelectElement;
const loadBtn = root.querySelector<HTMLButtonElement>('[data-load]') as HTMLButtonElement;
const jumpBtn = root.querySelector<HTMLButtonElement>('[data-jump]') as HTMLButtonElement;
const middleBtn = root.querySelector<HTMLButtonElement>('[data-middle]') as HTMLButtonElement;
const note = root.querySelector<HTMLElement>('[data-note]') as HTMLElement;

const fmt = (n: number, d = 0): string => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
function setStat(p: Pane, key: string, value: string, bad = false): void {
  const el = p.stats.querySelector<HTMLElement>(`[data-stat="${key}"]`);
  if (!el) return;
  el.textContent = value;
  el.classList.toggle('bad', bad);
}

let panes: Pane[] = [];
function createPanes(): void {
  panes = [...root.querySelectorAll<HTMLElement>('[data-pane]')].map((el) => {
    const id = el.dataset.pane as string;
    const slot = el.querySelector('.pane-editor') as HTMLElement;
    slot.querySelector('iframe')?.remove();
    const frame = document.createElement('iframe');
    frame.title = `${el.dataset.label} editor`;
    frame.src = new URL(`compare/${id}.html`, document.baseURI).href;
    slot.appendChild(frame);
    const stats = el.querySelector('.pane-stats') as HTMLElement;
    for (const s of stats.querySelectorAll<HTMLElement>('[data-stat]')) {
      s.textContent = '–';
      s.classList.remove('bad');
    }
    const waiters: { type: Report['type']; resolve: (r: Report) => void }[] = [];
    let readyResolve!: () => void;
    const pane: Pane = {
      id,
      frame,
      stats,
      ready: new Promise((r) => (readyResolve = r)),
      wait: (type) => new Promise((resolve) => waiters.push({ type, resolve })),
    };
    addEventListener('message', (e: MessageEvent) => {
      if (e.source !== frame.contentWindow || !e.data?.glyphpadCompare) return;
      const r = e.data as Report;
      if (r.type === 'ready') readyResolve();
      if (r.type === 'live') setStat(pane, 'live', fmt(r.dropped), r.dropped > 0);
      const i = waiters.findIndex((w) => w.type === r.type);
      if (i >= 0) waiters.splice(i, 1)[0]?.resolve(r);
    });
    return pane;
  });
}

const send = (p: Pane, c: Command): void => p.frame.contentWindow?.postMessage(c, location.origin);

async function load(): Promise<void> {
  const mb = Number(sizeSel.value);
  root.classList.add('busy', 'started');
  loadBtn.disabled = jumpBtn.disabled = middleBtn.disabled = sizeSel.disabled = true;
  // The iframes are created on the first load, so the page doesn't download three editors up front.
  createPanes();
  for (const p of panes) {
    note.textContent = `Loading the ${mb} MB file into ${p.frame.title.replace(' editor', '')}…`;
    p.frame.parentElement?.classList.add('loading');
    await p.ready;
    send(p, { cmd: 'mount', mb });
    const r = (await p.wait('mounted')) as Extract<Report, { type: 'mounted' }>;
    p.frame.parentElement?.classList.remove('loading');
    setStat(p, 'load', `${fmt(r.loadMs)} ms`);
    setStat(p, 'heap', r.heapMB === null ? 'n/a' : `${fmt(r.heapMB)} MB`);
    setStat(p, 'nodes', fmt(r.nodes));
    root.dataset.lines = String(r.lines);
  }
  note.textContent = `${fmt(Number(root.dataset.lines))} lines of JavaScript in each editor. Scroll, drag the scrollbar, type, or run the jump test.`;
  root.classList.remove('busy');
  loadBtn.textContent = 'Reload';
  loadBtn.disabled = jumpBtn.disabled = middleBtn.disabled = sizeSel.disabled = false;
}

async function jump(): Promise<void> {
  root.classList.add('busy');
  jumpBtn.disabled = loadBtn.disabled = middleBtn.disabled = sizeSel.disabled = true;
  const frames = 120;
  for (const p of panes) {
    note.textContent = `Jump test: ${frames} random scroll positions, one per frame, in ${p.frame.title.replace(' editor', '')}…`;
    p.frame.parentElement?.classList.add('testing');
    send(p, { cmd: 'jump', frames });
    const r = (await p.wait('jumped')) as Extract<Report, { type: 'jumped' }>;
    p.frame.parentElement?.classList.remove('testing');
    setStat(p, 'jump', `${r.dropped} / ${r.frames}`, r.dropped > 0);
  }
  note.textContent = 'Jump test done. "Dropped" counts frames that took over 1.5× your display\'s frame interval.';
  root.classList.remove('busy');
  jumpBtn.disabled = loadBtn.disabled = middleBtn.disabled = sizeSel.disabled = false;
}

loadBtn.addEventListener('click', () => void load());
jumpBtn.addEventListener('click', () => void jump());
middleBtn.addEventListener('click', () => {
  for (const p of panes) send(p, { cmd: 'middle' });
  note.textContent = 'Each cursor is at the end of the middle line. Click into a pane and start typing.';
});
