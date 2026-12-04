// The landing page's language-features editor: glyphpad with Lezer TypeScript highlighting, the
// VS Code keymap (@glyphpad/keys) and the TypeScript language server the demo runs in a Web Worker
// (@glyphpad/lsp): hover, diagnostics and go-to-definition (F12 or Cmd/Ctrl+click). It mounts when
// the section scrolls into view, so the landing page doesn't start a language server up front.
import { EditorState, EditorView, darkTheme } from '../../../packages/core/src/index.js';
import { basicSetup } from '../../../packages/core/src/basic-setup.js';
import { lezer } from '../../../packages/core/src/lang-lezer.js';
import { dark } from '../../../packages/core/src/themes/dark.js';
import { createKeymap } from '../../../packages/keys/src/index.js';
import { keymapHooks } from '../../../packages/keys/src/editor.js';
import { inputHooks } from '../../../packages/core/src/index.js';
import { LanguageServerClient, languageServer, workerTransport } from '../../../packages/lsp/src/index.js';
import { motionBlur } from '../../../packages/motion-blur/src/index.js';
import { vscodeKeymap } from '../../demo/src/keymap/vscode-keymap.js';
import { parser } from '@lezer/javascript';

const SAMPLE = `// Hover a name to see its type. F12 or Cmd/Ctrl+click jumps to its definition.
// The squiggle at the bottom is a real TypeScript error, from a language server in a Web Worker.
interface Point { x: number; y: number }

/** Straight-line distance between two points. */
function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** A polyline you can extend one point at a time. */
class Path {
  private readonly points: Point[] = [];
  add(p: Point): this {
    this.points.push(p);
    return this;
  }
  get length(): number {
    let total = 0;
    for (let i = 1; i < this.points.length; i++) total += distance(this.points[i - 1]!, this.points[i]!);
    return total;
  }
}

const route = new Path().add({ x: 0, y: 0 }).add({ x: 3, y: 4 });
// Try fixing this one:
const label: string = route.length;
`;

const root = document.getElementById('playground') as HTMLElement;
const host = root.querySelector('.playground-editor') as HTMLElement;
const status = root.querySelector('[data-lsp-status]') as HTMLElement;

function mount(): void {
  const client = new LanguageServerClient({
    transport: workerTransport(new URL('demo/typescript-server.worker.js', new URL(root.dataset.root ?? '/', location.href))),
  });
  client.ready.then(
    () => (status.textContent = 'TypeScript language server running'),
    () => (status.textContent = 'The language server failed to start'),
  );
  const state = EditorState.create({
    doc: SAMPLE,
    extensions: [
      basicSetup,
      lezer({ parser: parser.configure({ dialect: 'ts' }), name: 'typescript', lineComment: '//' }),
      dark,
      inputHooks.of(keymapHooks(createKeymap({ bindings: vscodeKeymap }))),
      languageServer({ client, uri: 'file:///playground/route.ts', languageId: 'typescript' }),
      motionBlur(),
    ],
  });
  host.textContent = '';
  const view = new EditorView({ parent: host, state, theme: darkTheme, font: { family: '"JetBrains Mono", monospace', size: 13, lineHeight: 19 / 13 } });
  (window as unknown as { playground: EditorView }).playground = view;
}

const io = new IntersectionObserver((entries) => {
  if (!entries.some((e) => e.isIntersecting)) return;
  io.disconnect();
  void document.fonts.load('13px "JetBrains Mono"').finally(mount);
});
io.observe(root);
