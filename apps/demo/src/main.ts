import { EditorState, EditorView, darkTheme, lightTheme } from '../../../packages/core/src/index.js';
import { longLine, manyLines, sampleDoc } from './docs.js';

const FAMILY = 'JetBrains Mono';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const editorEl = $<HTMLDivElement>('editor');
const docSel = $<HTMLSelectElement>('doc');
const themeSel = $<HTMLSelectElement>('theme');
const sizeSel = $<HTMLSelectElement>('size');
const statsBox = $<HTMLInputElement>('stats');
const status = $<HTMLSpanElement>('status');

const docs: Record<string, () => string> = {
  sample: sampleDoc,
  lines: () => manyLines(1_000_000),
  long: () => longLine(5 * 1024 * 1024),
};
const cache = new Map<string, EditorState>();

function stateFor(key: string): EditorState {
  let state = cache.get(key);
  if (!state) {
    const t0 = performance.now();
    state = EditorState.create({ doc: (docs[key] ?? sampleDoc)() });
    status.textContent = `${state.doc.lineCount.toLocaleString()} lines, ${(state.doc.length / 1048576).toFixed(1)} MB, loaded in ${Math.round(performance.now() - t0)} ms`;
    cache.set(key, state);
  }
  return state;
}

function theme(): typeof lightTheme {
  return themeSel.value === 'dark' ? darkTheme : lightTheme;
}

let view: EditorView | null = null;

function mount(): void {
  view?.destroy();
  view = new EditorView({
    parent: editorEl,
    state: stateFor(docSel.value),
    font: { family: `"${FAMILY}", ui-monospace, monospace`, size: Number(sizeSel.value) },
    theme: theme(),
    statsOverlay: statsBox.checked,
  });
}

async function loadFont(): Promise<void> {
  try {
    const face = new FontFace(FAMILY, `url(${new URL('./fonts/JetBrainsMono-Regular.woff2', import.meta.url).href})`);
    document.fonts.add(await face.load());
  } catch {
    // The editor measures whichever monospace font it gets.
  }
}

const params = new URLSearchParams(location.search);
if (params.get('theme') === 'dark' || (!params.has('theme') && matchMedia('(prefers-color-scheme: dark)').matches)) themeSel.value = 'dark';
if (params.has('doc') && docs[params.get('doc')!]) docSel.value = params.get('doc')!;
document.documentElement.dataset.theme = themeSel.value;

docSel.addEventListener('change', () => {
  status.textContent = 'Generating…';
  // Let the status paint before a large document is generated.
  setTimeout(() => {
    view?.setState(stateFor(docSel.value));
  }, 16);
});
themeSel.addEventListener('change', () => {
  document.documentElement.dataset.theme = themeSel.value;
  view?.setTheme(theme());
});
sizeSel.addEventListener('change', mount);
statsBox.addEventListener('change', () => view?.setStatsOverlay(statsBox.checked));

await loadFont();
mount();
(window as unknown as { view: EditorView | null }).view = view;
