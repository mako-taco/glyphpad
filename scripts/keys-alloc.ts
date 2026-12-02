// Zero-allocation keystroke check for @glyphpad/keys (plan §11.5): 10,000 synthetic keydowns and
// keyups through the built bundle with the demo's VS Code keymap, under V8's sampling heap
// profiler. Fails when any sample is attributed to the keys bundle. Also prints the cost per keydown.
// Run after `pnpm build`: `pnpm keys:alloc`.
import { Session } from 'node:inspector/promises';
import { fileURLToPath } from 'node:url';
import { vscodeKeymap } from '../apps/demo/src/keymap/vscode-keymap.js';

const bundle = fileURLToPath(new URL('../packages/keys/dist/index.bench.js', import.meta.url));
const keys = (await import(bundle)) as typeof import('../packages/keys/src/index.js');

const keymap = keys.createKeymap({
  platform: 'linux',
  bindings: [
    ...vscodeKeymap,
    { key: 'g g', command: 'vim.top', when: 'vimNormal' },
    { key: 'ctrl+[KeyQ]', command: 'physical' },
    { key: 'shift shift', command: 'quickOpen' },
  ],
});
const context = keys.createContext({ editorTextFocus: true, readOnly: false, tabFocusMode: false, vimNormal: false });
let ran = 0;
const d = keys.createDispatcher(keymap, { context, run: () => void ran++ });

function noop(): void {}
function ev(key: string, code: string, mods = '') {
  return {
    key, code,
    ctrlKey: mods.includes('ctrl'), shiftKey: mods.includes('shift'), altKey: mods.includes('alt'), metaKey: mods.includes('meta'),
    getModifierState: () => false, repeat: false, isComposing: false, keyCode: 0, timeStamp: 0,
    preventDefault: noop, stopPropagation: noop,
  };
}
// Keydown (and keyup) mix: typing that matches nothing, plain and modified bindings, a chord, a
// when-clause that fails, a physical binding, a non-Latin layout, IME, and a modifier tap.
const downs = [
  ev('a', 'KeyA'), ev('B', 'KeyB', 'shift'), ev('g', 'KeyG'), ev(' ', 'Space'),
  ev('d', 'KeyD', 'ctrl'), ev('ArrowUp', 'ArrowUp', 'alt'), ev('ArrowRight', 'ArrowRight', 'shift'),
  ev('k', 'KeyK', 'ctrl'), ev('c', 'KeyC', 'ctrl'),
  ev('Escape', 'Escape'), ev('q', 'KeyQ', 'ctrl'), ev('с', 'KeyC', 'ctrl'), ev('F1', 'F1'),
  { ...ev('a', 'KeyA'), isComposing: true }, { ...ev('Process', 'KeyA'), keyCode: 229 },
  ev('Shift', 'ShiftLeft', 'shift'),
];
const ups = downs.map((e) => ({ ...e, shiftKey: false }));

/** The driver: indexing preallocated events only, so every sample under it is the bundle's. */
function step(i: number): void {
  const k = i % downs.length;
  d.keydown(downs[k]!);
  d.keyup(ups[k]!);
}

for (let i = 0; i < 200_000; i++) step(i);

const session = new Session();
session.connect();
await session.post('HeapProfiler.enable');
await session.post('HeapProfiler.startSampling', { samplingInterval: 32, includeObjectsCollectedByMinorGC: true, includeObjectsCollectedByMajorGC: true });
for (let i = 0; i < 10_000; i++) step(i);
const { profile } = await session.post('HeapProfiler.stopSampling');

interface Node { callFrame: { url: string; functionName: string; lineNumber: number }; selfSize: number; children: Node[] }
let bytes = 0;
const where: string[] = [];
const verbose = process.env.KEYS_ALLOC_VERBOSE === '1';
(function walk(n: Node): void {
  if (verbose && n.selfSize > 0) console.log(`  ${n.selfSize} B ${n.callFrame.url} ${n.callFrame.functionName}`);
  // `step` allocates nothing itself; the keys functions V8 inlines into it report its frame.
  const inBundle = n.callFrame.url.includes('packages/keys/dist') || (n.callFrame.url === import.meta.url && n.callFrame.functionName === 'step');
  if (n.selfSize > 0 && inBundle) {
    bytes += n.selfSize;
    where.push(`${n.selfSize} B in ${n.callFrame.functionName || '(anonymous)'}:${n.callFrame.lineNumber + 1}`);
  }
  for (const c of n.children) walk(c);
})(profile.head as Node);

const N = 1_000_000;
const t0 = performance.now();
for (let i = 0; i < N; i++) step(i);
const ns = ((performance.now() - t0) * 1e6) / N;
console.log(`@glyphpad/keys: ${keymap.bindings().length} bindings, 10,000 keystrokes sampled: ${bytes} B in the bundle; ${ns.toFixed(0)} ns per keydown+keyup (${ran} commands ran)`);
if (bytes > 0) {
  console.error(where.join('\n'));
  process.exit(1);
}
