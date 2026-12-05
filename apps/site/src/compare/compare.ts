// The landing page's live comparison: one iframe per editor (compare/<id>.html) in a tab group,
// each loading the same benchmark file, and a table of every editor's numbers below. Editors load
// and run tests one at a time, with their tab shown, so they don't compete for frames.
import type { Command, Report } from './frame.js';

/** The site build's id, so the frames' pages aren't served stale from the browser cache. */
declare const __BUILD__: string;

interface Pane {
  id: string;
  label: string;
  frame: HTMLIFrameElement;
  slot: HTMLElement;
  row: HTMLElement;
  ready: Promise<void>;
  wait: (type: Report['type']) => Promise<Report>;
}

const root = document.getElementById('compare') as HTMLElement;
const sizeSel = root.querySelector<HTMLSelectElement>('[data-size]') as HTMLSelectElement;
const loadBtn = root.querySelector<HTMLButtonElement>('[data-load]') as HTMLButtonElement;
const jumpBtn = root.querySelector<HTMLButtonElement>('[data-jump]') as HTMLButtonElement;
const note = root.querySelector<HTMLElement>('[data-note]') as HTMLElement;
const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-tab]')];

const fmt = (n: number, d = 0): string => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });

function setStat(row: HTMLElement, key: string, value: string, bad = false): void {
  const el = row.querySelector<HTMLElement>(`[data-stat="${key}"]`);
  if (!el) return;
  el.textContent = value;
  el.classList.toggle('bad', bad);
}

/** Shows one editor's tab. */
function activate(id: string): void {
  for (const t of tabs) {
    const on = t.dataset.tab === id;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-pane]')) el.classList.toggle('active', el.dataset.pane === id);
}
const activeTab = (): string => tabs.find((t) => t.classList.contains('active'))?.dataset.tab ?? 'glyphpad';
for (const t of tabs) t.addEventListener('click', () => activate(t.dataset.tab as string));

let panes: Pane[] = [];
function createPanes(): void {
  panes = [...root.querySelectorAll<HTMLElement>('[data-pane]')].map((el) => {
    const id = el.dataset.pane as string;
    const slot = el.querySelector('.pane-editor') as HTMLElement;
    slot.textContent = '';
    const frame = document.createElement('iframe');
    frame.title = `${el.dataset.label} editor`;
    frame.src = new URL(`compare/${id}.html?v=${__BUILD__}`, document.baseURI).href;
    slot.appendChild(frame);
    const row = root.querySelector(`[data-row="${id}"]`) as HTMLElement;
    for (const s of row.querySelectorAll<HTMLElement>('[data-stat]')) {
      s.textContent = '–';
      s.classList.remove('bad');
    }
    const waiters: { type: Report['type']; resolve: (r: Report) => void }[] = [];
    let readyResolve!: () => void;
    const pane: Pane = {
      id,
      label: el.dataset.label as string,
      frame,
      slot,
      row,
      ready: new Promise((r) => (readyResolve = r)),
      wait: (type) => new Promise((resolve) => waiters.push({ type, resolve })),
    };
    addEventListener('message', (e: MessageEvent) => {
      if (e.source !== frame.contentWindow || !e.data?.glyphpadCompare) return;
      const r = e.data as Report;
      if (r.type === 'ready') readyResolve();
      if (r.type === 'live') setStat(row, 'live', fmt(r.dropped), r.dropped > 0);
      const i = waiters.findIndex((w) => w.type === r.type);
      if (i >= 0) waiters.splice(i, 1)[0]?.resolve(r);
    });
    return pane;
  });
}

const send = (p: Pane, c: Command): void => p.frame.contentWindow?.postMessage(c, location.origin);
function setBusy(busy: boolean): void {
  root.classList.toggle('busy', busy);
  loadBtn.disabled = jumpBtn.disabled = sizeSel.disabled = busy;
}

async function load(): Promise<void> {
  const mb = Number(sizeSel.value);
  root.classList.add('started');
  setBusy(true);
  // The iframes are created on the first load, so the page doesn't download three editors up front.
  createPanes();
  for (const p of panes) {
    activate(p.id);
    note.textContent = `Loading the ${mb} MB file into ${p.label}…`;
    p.slot.classList.add('loading');
    await p.ready;
    send(p, { cmd: 'mount', mb });
    const r = (await p.wait('mounted')) as Extract<Report, { type: 'mounted' }>;
    p.slot.classList.remove('loading');
    setStat(p.row, 'load', `${fmt(r.loadMs)} ms`);
    setStat(p.row, 'heap', `${p.row.getAttribute(`data-heap-${mb}`) ?? '–'} MB`);
    setStat(p.row, 'nodes', fmt(r.nodes));
    root.dataset.lines = String(r.lines);
  }
  activate('glyphpad');
  note.textContent = `${fmt(Number(root.dataset.lines))} lines of JavaScript in each editor. Switch tabs, scroll, drag the scrollbar, type, or run the jump test.`;
  setBusy(false);
}

async function jump(): Promise<void> {
  const shown = activeTab();
  setBusy(true);
  const frames = 120;
  for (const p of panes) {
    activate(p.id);
    note.textContent = `Jump test: ${frames} random scroll positions, one per frame, in ${p.label}…`;
    p.slot.classList.add('testing');
    send(p, { cmd: 'jump', frames });
    const r = (await p.wait('jumped')) as Extract<Report, { type: 'jumped' }>;
    p.slot.classList.remove('testing');
    setStat(p.row, 'jump', `${r.dropped} / ${r.frames}`, r.dropped > 0);
  }
  activate(shown);
  note.textContent = 'Jump test done. "Dropped" counts frames that took over 1.5× your display\'s frame interval.';
  setBusy(false);
}

loadBtn.addEventListener('click', () => void load());
jumpBtn.addEventListener('click', () => void jump());
