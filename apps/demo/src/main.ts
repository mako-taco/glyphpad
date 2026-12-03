import { basicSetup } from '../../../packages/core/src/basic-setup.js';
import { Compartment, EditorState, EditorView, darkTheme, lightTheme, type Extension } from '../../../packages/core/src/index.js';
import { lezer } from '../../../packages/core/src/lang-lezer.js';
import { textmate } from '../../../packages/core/src/lang-textmate.js';
import { dark as darkSyntax } from '../../../packages/core/src/themes/dark.js';
import { statsOverlay } from '../../../packages/core/src/stats.js';
import { light as lightSyntax } from '../../../packages/core/src/themes/light.js';
import { parser as jsParser } from '@lezer/javascript';
import { motionBlur } from '../../../packages/motion-blur/src/index.js';
import { LanguageServerClient, languageServer, workerTransport, type Location } from '../../../packages/lsp/src/index.js';
import { SAMPLE_URI, SCRIPT_URI, serverFiles } from './lsp/files.js';
import { largeScript, longLine, manyLines, pythonSample, sampleDoc } from './docs.js';
import { Shell } from './keymap/shell.js';
import { breakpoints, trailingWhitespace, wordInfo } from './showcase.js';
import { MetricsRecorder } from './metrics/recorder.js';
import type { MetricsExport } from './metrics/schema.js';
import { formatSummary } from './metrics/summary.js';

const FAMILY = 'JetBrains Mono';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const editorEl = $<HTMLDivElement>('editor');
const docSel = $<HTMLSelectElement>('doc');
const themeSel = $<HTMLSelectElement>('theme');
const sizeSel = $<HTMLSelectElement>('size');
const statsBox = $<HTMLInputElement>('stats');
const blurBox = $<HTMLInputElement>('blur');
const blurStrength = $<HTMLInputElement>('blur-strength');
const blurValue = $<HTMLOutputElement>('blur-value');
/** The motion-blur plugin lives in a compartment of every document's state. */
const effects = new Compartment();
/** The plugin showcase toggles, also a compartment per state. */
const showcase = new Compartment();
const bpBox = $<HTMLInputElement>('bp');
const trailingBox = $<HTMLInputElement>('trailing');
const hoverBox = $<HTMLInputElement>('hover');
/** The syntax theme follows the theme selector; documents with a language get highlighting (M7). */
const syntaxColors = new Compartment();
// ?worker parses the Lezer languages in Web Workers (glyphpad/lang-lezer-worker); the build bundles them.
const inWorker = new URLSearchParams(location.search).has('worker');
const lezerWorker = (name: string) => (inWorker ? () => new Worker(new URL(`${name}.worker.js`, document.baseURI), { type: 'module' }) : undefined);
const typescript = lezer({ parser: jsParser.configure({ dialect: 'ts' }), name: 'typescript', lineComment: '//', worker: lezerWorker('typescript') });
const javascript = lezer({ parser: jsParser, name: 'javascript', lineComment: '//', worker: lezerWorker('javascript') });
// A TextMate grammar in a worker (glyphpad/lang-textmate); the build copies the worker, WASM and grammar beside the page.
const python = textmate({
  scopeName: 'source.python',
  grammar: () => fetch(new URL('grammars/python.json', document.baseURI)).then((r) => r.json() as Promise<object>),
  workerUrl: new URL('textmate.worker.js', document.baseURI),
  wasmUrl: new URL('onig.wasm', document.baseURI),
});
const status = $<HTMLSpanElement>('status');
const lspBox = $<HTMLInputElement>('lsp');
/** The language server extension, a compartment of every state; only the sample document has a server. */
const lspSlot = new Compartment();
let tsClient: LanguageServerClient | null = null;

/** The TypeScript language server, started in a Web Worker the first time a document needs it (@glyphpad/lsp). */
function typescriptServer(): LanguageServerClient {
  if (!tsClient || tsClient.closed) {
    tsClient = new LanguageServerClient({
      transport: workerTransport(new URL('typescript-server.worker.js', document.baseURI)),
      initializationOptions: { files: serverFiles },
    });
    tsClient.ready.then(
      (r) => console.info(`language server ready: ${r.serverInfo?.name ?? '?'} ${r.serverInfo?.version ?? ''}`),
      (e: unknown) => console.warn('language server failed to start', e),
    );
  }
  return tsClient;
}

/** Definitions in other files (the declarations, the standard library) show in the status bar. */
function openLocation(loc: Location): void {
  const name = loc.uri.slice(loc.uri.lastIndexOf('/') + 1);
  status.textContent = `Definition in ${name}:${loc.range.start.line + 1}:${loc.range.start.character + 1} (another file)`;
}

/** Documents with a language server: their URI and LSP language id. */
const lspDocs: Record<string, { uri: string; languageId: string }> = {
  sample: { uri: SAMPLE_URI, languageId: 'typescript' },
  script: { uri: SCRIPT_URI, languageId: 'javascript' },
};
const lspExts = new Map<string, { client: LanguageServerClient; ext: Extension }>();

function lspExtension(key: string): Extension {
  const doc = lspDocs[key];
  if (!lspBox.checked || !doc) return [];
  const client = typescriptServer();
  // The same extension value each time, so reconfiguring a state that has it changes nothing.
  let entry = lspExts.get(key);
  if (entry?.client !== client) lspExts.set(key, (entry = { client, ext: languageServer({ client, ...doc, openLocation }) }));
  return entry.ext;
}

function applyLsp(): void {
  view?.dispatch({ effects: lspSlot.reconfigure(lspExtension(shownKey)) });
}
const shell = new Shell($<HTMLSpanElement>('keys-status'));

const docs: Record<string, () => string> = {
  sample: sampleDoc,
  script: () => largeScript(10 * 1024 * 1024),
  python: pythonSample,
  lines: () => manyLines(1_000_000),
  long: () => longLine(5 * 1024 * 1024),
};
const languages: Record<string, Extension> = { sample: typescript, script: javascript, python };
const cache = new Map<string, EditorState>();

function stateFor(key: string): EditorState {
  let state = cache.get(key);
  if (!state) {
    const t0 = performance.now();
    state = EditorState.create({ doc: (docs[key] ?? sampleDoc)(), extensions: [basicSetup, statsOverlay(), shell.extensions, effects.of(blurExtension()), showcase.of(showcaseExtensions()), languages[key] ?? [], lspSlot.of(lspExtension(key)), syntaxColors.of(syntaxTheme())] });
    status.textContent = `${state.doc.lineCount.toLocaleString()} lines, ${(state.doc.length / 1048576).toFixed(1)} MB, loaded in ${Math.round(performance.now() - t0)} ms`;
    cache.set(key, state);
  }
  return state;
}

function theme(): typeof lightTheme {
  return themeSel.value === 'dark' ? darkTheme : lightTheme;
}

function syntaxTheme(): Extension {
  return themeSel.value === 'dark' ? darkSyntax : lightSyntax;
}

/** Cached documents get the current syntax theme when they're shown again. */
function applySyntaxTheme(): void {
  view?.dispatch({ effects: syntaxColors.reconfigure(syntaxTheme()) });
}

let view: EditorView | null = null;
let shownKey = '';

/** Keeps the edited state, so switching documents or font sizes doesn't drop edits. */
function keepState(): void {
  if (view && shownKey) cache.set(shownKey, view.state);
}

function blurStrengthValue(): number | null {
  return blurBox.checked ? Number(blurStrength.value) : null;
}

function blurExtension(): Extension {
  const strength = blurStrengthValue();
  return strength === null ? [] : motionBlur({ strength });
}

function showcaseExtensions(): Extension {
  return [bpBox.checked ? breakpoints() : [], trailingBox.checked ? trailingWhitespace() : [], hoverBox.checked ? wordInfo() : []];
}

function applyShowcase(): void {
  view?.dispatch({ effects: showcase.reconfigure(showcaseExtensions()) });
}

/** Applies the toggle and slider; cached documents get it when they're shown again. */
function applyBlur(): void {
  blurValue.textContent = Number(blurStrength.value).toFixed(2);
  blurStrength.disabled = !blurBox.checked;
  view?.dispatch({ effects: effects.reconfigure(blurExtension()) });
}

function mount(): void {
  keepState();
  view?.destroy();
  shownKey = docSel.value;
  view = new EditorView({
    parent: editorEl,
    state: stateFor(docSel.value),
    font: { family: `"${FAMILY}", ui-monospace, monospace`, size: Number(sizeSel.value) },
    theme: theme(),
    wheel: { zoom: true },
    statsOverlay: statsBox.checked,
    // `?canvas2d` shows the Canvas2D fallback renderer (§7.4), which basicSetup provides.
    renderer: new URLSearchParams(location.search).has('canvas2d') ? 'canvas2d' : 'auto',
  });
  shell.view = view;
  applyBlur();
  applyShowcase();
  applySyntaxTheme();
  applyLsp();
  view.focus();
  (window as unknown as { view: EditorView | null }).view = view;
}

async function loadFont(): Promise<void> {
  try {
    // Bold and italic faces for syntax styles (§6.1); without them the browser synthesizes both.
    const faces = [
      ['Regular', 'normal', 'normal'],
      ['Bold', 'bold', 'normal'],
      ['Italic', 'normal', 'italic'],
      ['BoldItalic', 'bold', 'italic'],
    ] as const;
    const loaded = await Promise.all(faces.map(([file, weight, style]) => new FontFace(FAMILY, `url(${new URL(`./fonts/JetBrainsMono-${file}.woff2`, import.meta.url).href})`, { weight, style }).load()));
    for (const face of loaded) document.fonts.add(face);
  } catch {
    // The editor measures whichever monospace font it gets.
  }
}

const params = new URLSearchParams(location.search);
if (params.get('theme') === 'dark' || (!params.has('theme') && matchMedia('(prefers-color-scheme: dark)').matches)) themeSel.value = 'dark';
if (params.has('doc') && docs[params.get('doc')!]) docSel.value = params.get('doc')!;
if (params.has('nolsp')) lspBox.checked = false;
// ?blur turns motion blur on; ?blur=0.8 also sets its strength.
if (params.has('blur') && params.get('blur') !== '0') {
  blurBox.checked = true;
  const strength = Number(params.get('blur'));
  if (strength > 0 && strength <= 1) blurStrength.value = String(strength);
}
document.documentElement.dataset.theme = themeSel.value;
const workerBox = $<HTMLInputElement>('worker');
workerBox.checked = inWorker;
workerBox.addEventListener('change', () => {
  const url = new URL(location.href);
  if (workerBox.checked) url.searchParams.set('worker', '');
  else url.searchParams.delete('worker');
  url.searchParams.set('doc', docSel.value);
  location.href = url.href;
});

docSel.addEventListener('change', () => {
  status.textContent = 'Generating…';
  // Let the status paint before a large document is generated.
  setTimeout(() => {
    keepState();
    shownKey = docSel.value;
    view?.setState(stateFor(docSel.value));
    applyBlur();
    applyShowcase();
    applySyntaxTheme();
    applyLsp();
    view?.focus();
  }, 16);
});
themeSel.addEventListener('change', () => {
  document.documentElement.dataset.theme = themeSel.value;
  view?.setTheme(theme());
  applySyntaxTheme();
});
sizeSel.addEventListener('change', mount);
statsBox.addEventListener('change', () => view?.setStatsOverlay(statsBox.checked));
blurBox.addEventListener('change', applyBlur);
blurStrength.addEventListener('input', applyBlur);
for (const box of [bpBox, trailingBox, hoverBox]) box.addEventListener('change', applyShowcase);
lspBox.addEventListener('change', applyLsp);

// --- Metrics recording (apps/demo/METRICS.md) ------------------------------------------------------

const recordBtn = $<HTMLButtonElement>('record');
const panel = $<HTMLDivElement>('metrics');
const summaryEl = $<HTMLPreElement>('metrics-summary');
const note = $<HTMLSpanElement>('metrics-note');
const recorder = new MetricsRecorder({ view: () => view, docKey: () => docSel.value, statsOverlay: () => statsBox.checked, motionBlur: blurStrengthValue });
let lastExport: MetricsExport | null = null;
let lastSummary = '';
let recordTimer: ReturnType<typeof setInterval> | null = null;

function toggleRecording(): void {
  if (recorder.recording) recorder.stop();
  else {
    recorder.start();
    recordBtn.classList.add('on');
    recordTimer = setInterval(() => (recordBtn.textContent = `■ Stop (${Math.floor(recorder.elapsedMs / 1000)} s)`), 250);
    recordBtn.textContent = '■ Stop (0 s)';
  }
}

recorder.onStop = (ex) => {
  if (recordTimer) clearInterval(recordTimer);
  recordBtn.classList.remove('on');
  recordBtn.textContent = '● Record';
  lastExport = ex;
  lastSummary = formatSummary(ex);
  summaryEl.textContent = lastSummary;
  note.textContent = '';
  panel.hidden = false;
};

function download(): void {
  if (!lastExport) return;
  const blob = new Blob([JSON.stringify(lastExport)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `glyphpad-metrics-${lastExport.recordedAt.replace(/[:.]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function copySummary(): Promise<void> {
  try {
    await navigator.clipboard.writeText(lastSummary);
    note.textContent = 'Summary copied.';
  } catch {
    getSelection()?.selectAllChildren(summaryEl);
    note.textContent = 'Clipboard unavailable: the summary is selected, press ⌘C.';
  }
}

recordBtn.addEventListener('click', toggleRecording);
$<HTMLButtonElement>('metrics-download').addEventListener('click', download);
$<HTMLButtonElement>('metrics-copy').addEventListener('click', () => void copySummary());
$<HTMLButtonElement>('metrics-close').addEventListener('click', () => (panel.hidden = true));
addEventListener('keydown', (e) => {
  if (e.code === 'KeyR' && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    toggleRecording();
  }
});

await loadFont();
mount();
(window as unknown as { recorder: MetricsRecorder }).recorder = recorder;

if (params.has('record')) {
  toggleRecording();
  const seconds = Number(params.get('record'));
  if (seconds > 0) setTimeout(() => recorder.stop(), seconds * 1000);
}
