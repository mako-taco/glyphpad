<!-- order: 3 -->
# Language servers

`@glyphpad/lsp` connects glyphpad to existing language servers over the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/). One extension gives a document:

- **Document sync**: the server gets the text on open, incremental changes as you type (or the full text, if the server asks for it), and a close when the document leaves the editor.
- **Diagnostics**: errors, warnings and hints as squiggles, kept on the right text while you edit until the server publishes again, and listed in the hover tooltip.
- **Hover**: type information and docs in a tooltip, with Markdown rendered.
- **Go to definition**: the `lsp.goToDefinition` command, and Cmd+click (Ctrl+click on Windows and Linux). While the modifier is held, the word under the pointer is underlined when the server knows its definition.

The package uses only glyphpad's public API, so it's also a complete example of a real plugin.

## Quick start

```ts
import { EditorState, EditorView } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';
import { LanguageServerClient, languageServer, workerTransport } from '@glyphpad/lsp';

const client = new LanguageServerClient({
  transport: workerTransport(new URL('./typescript-server.worker.js', import.meta.url)),
  rootUri: 'file:///project',
});

const view = new EditorView({
  parent: document.getElementById('editor')!,
  state: EditorState.create({
    doc: 'const x: number = "one";\n',
    extensions: [
      basicSetup,
      languageServer({ client, uri: 'file:///project/src/main.ts', languageId: 'typescript' }),
    ],
  }),
});
```

Bind `lsp.goToDefinition` to F12 (or whatever you like) in your keymap. Cmd/Ctrl+click works without a binding.

## The client

A `LanguageServerClient` is one connection to one server. It sends `initialize` as soon as it's created; `client.ready` resolves with the server's capabilities and info. Requests made before then are queued and sent in order.

```ts
import { LanguageServerClient, webSocketTransport } from '@glyphpad/lsp';

const client = new LanguageServerClient({
  transport: webSocketTransport('wss://example.com/lsp/python'),
  rootUri: 'file:///workspace',
  workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
  initializationOptions: { /* server-specific */ },
  timeout: 10_000,
  log: (type, message) => console[type === 'error' ? 'error' : 'debug'](message),
});

const { serverInfo, capabilities } = await client.ready;
console.log(serverInfo?.name, capabilities.hoverProvider);
```

| Option | Default | Meaning |
|---|---|---|
| `transport` | required | How messages travel (see [Transports](#transports)) |
| `rootUri` | `null` | The workspace root sent with `initialize` |
| `workspaceFolders` | `null` | Workspace folders sent with `initialize`, and the answer to `workspace/workspaceFolders` |
| `initializationOptions` | | Server-specific options |
| `capabilities` | | Client capabilities merged over the ones the package declares, per top-level key |
| `timeout` | 10000 | Milliseconds before a request is cancelled; 0 waits forever |
| `log` | console | Receives `window/logMessage` and `window/showMessage` |

One client serves any number of views and documents, each with its own `uri`. `client.shutdown()` asks the server to shut down and closes the transport; `client.closed` is then true and later requests reject.

## Transports

The client only needs something that moves JSON-RPC messages, so the server can run wherever suits it:

| Transport | Where the server runs | Notes |
|---|---|---|
| `workerTransport(url \| worker, options?)` | In a Web Worker, off the main thread | Structured-clone messages, the framing of `vscode-languageserver/browser`'s `BrowserMessageReader` and `BrowserMessageWriter`. `{ workerOptions }` is passed to `new Worker`; `{ terminate: false }` keeps the worker alive on close |
| `webSocketTransport(url \| socket, protocols?)` | In another process, behind a WebSocket bridge | One JSON message per frame, as `vscode-ws-jsonrpc` and most stdio-to-WebSocket bridges send. Messages are queued until the socket opens |
| `messagePortTransport(port)` | In a SharedWorker, an iframe, anything with `postMessage` | |

A `Transport` is `{ send(message), onMessage(handler), onClose?(handler), close() }`. Write your own for anything else, such as Electron IPC or a test double.

### Servers in a browser

Many servers are written in TypeScript on `vscode-languageserver` and run in a worker with little change: use `vscode-languageserver/browser` and replace file system access with documents the client sends. The glyphpad demo runs a complete TypeScript and JavaScript server this way, in [`apps/demo/src/lsp/typescript-server.worker.ts`](https://github.com/mako-taco/glyphpad/blob/main/apps/demo/src/lsp/typescript-server.worker.ts): TypeScript's `LanguageService` behind `vscode-languageserver/browser`, with diagnostics, hover and definitions, the standard library `.d.ts` files bundled in, and extra files passed through `initializationOptions`.

```ts
// typescript-server.worker.ts (abridged)
import { BrowserMessageReader, BrowserMessageWriter, createConnection, TextDocuments, TextDocumentSyncKind } from 'vscode-languageserver/browser';
import { TextDocument } from 'vscode-languageserver-textdocument';

const scope = self as unknown as ConstructorParameters<typeof BrowserMessageReader>[0];
const connection = createConnection(new BrowserMessageReader(scope), new BrowserMessageWriter(scope));
const documents = new TextDocuments(TextDocument);

connection.onInitialize(() => ({
  capabilities: { textDocumentSync: TextDocumentSyncKind.Incremental, hoverProvider: true, definitionProvider: true },
}));
connection.onHover(({ textDocument, position }) => {
  /* ask your language service */
  return null;
});

documents.listen(connection);
connection.listen();
```

Servers that need a real file system or a native runtime (rust-analyzer, gopls, pyright with a project on disk) run on a machine behind a WebSocket bridge instead.

## The extension

`languageServer(config)` connects one view's document to a client:

```ts
import { languageServer, revealRange, type Location } from '@glyphpad/lsp';
import type { EditorView } from 'glyphpad';
import { client } from './client.js';
declare function openFile(uri: string): Promise<EditorView>;

const lsp = languageServer({
  client,
  uri: 'file:///project/src/main.ts',
  languageId: 'typescript',
  hover: { delay: 400 },
  diagnostics: { colors: { warning: '#d29922', hint: '#8b949e80' } },
  definitionClick: 'mod',
  openLocation: async (location: Location) => {
    const other = await openFile(location.uri);
    revealRange(other, location.range);
  },
});
```

| Option | Default | Meaning |
|---|---|---|
| `client` | required | The `LanguageServerClient` |
| `uri` | required | The document's URI on the server, such as `file:///project/src/main.ts` |
| `languageId` | required | The LSP language id: `typescript`, `javascript`, `python`, `rust`, … |
| `hover` | `true` | `false` to turn hover off, or `{ delay, render }`. `render(hover, view)` returns your own DOM for a hover result |
| `diagnostics` | `true` | `false` to turn them off, or `{ colors }` with CSS hex colors per severity (`error`, `warning`, `info`, `hint`). Hints are invisible by default |
| `definitionClick` | `'mod'` | The click modifier for go to definition: `'mod'` (Cmd on macOS, Ctrl elsewhere), `'alt'`, or `false` for no click (the command stays) |
| `openLocation` | | Called when a definition is in another document. Definitions in the same document are handled for you: the cursor moves there and it's scrolled into view |

To switch a view to another file, give the new state its own `languageServer` with the new `uri`. If you reuse states, keep the extension value the same for a document, so reconfiguring doesn't close and reopen it on the server. Putting it in a `Compartment` lets you turn the server on and off without recreating the state.

### Multi-file projects

A typical project setup has one client per language and one state per open file:

```ts
import { EditorState, EditorView } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';
import { languageServer, revealRange, type LanguageServerClient, type Location } from '@glyphpad/lsp';
declare const client: LanguageServerClient;
declare function readFile(uri: string): Promise<string>;
declare const view: EditorView;

/** One state per open file, so each keeps its own undo history and selection. */
const states = new Map<string, EditorState>();
let currentUri = '';

async function open(uri: string): Promise<void> {
  if (currentUri) states.set(currentUri, view.state);
  let state = states.get(uri);
  if (!state) {
    const extensions = [basicSetup, languageServer({ client, uri, languageId: 'typescript', openLocation: goTo })];
    state = EditorState.create({ doc: await readFile(uri), extensions });
  }
  currentUri = uri;
  view.setState(state);
}

async function goTo(location: Location): Promise<void> {
  await open(location.uri);
  revealRange(view, location.range);
}
```

## Reading diagnostics

`diagnosticsOf(view)` returns the current diagnostics with their ranges as document offsets, sorted and mapped through any edits since the server published them. Use it for a problems list or a status-bar count:

```ts
import { diagnosticsOf } from '@glyphpad/lsp';
import { updateListener } from 'glyphpad';
declare const status: HTMLElement;

const problemCount = updateListener.of((u) => {
  const items = diagnosticsOf(u.view);
  const errors = items.filter((d) => d.severity === 'error').length;
  status.textContent = `${errors} errors, ${items.length - errors} other`;
});
```

Each item has `from`, `to`, `severity` (`'error' | 'warning' | 'info' | 'hint'`), `message`, `source`, `code` and the original LSP `diagnostic`. To watch a document's raw diagnostics as they arrive, use `client.onDiagnostics(uri, fn)`.

## Going further: your own requests

The extension covers sync, diagnostics, hover and definitions. Anything else the protocol offers (completion, references, rename, formatting, code actions, signature help) is a request away. Call `syncDocument(view)` first so the server has the latest text, and convert positions with the helpers:

```ts
import { syncDocument, toPosition, fromRange, languageServerConfig } from '@glyphpad/lsp';
import type { EditorView } from 'glyphpad';

interface TextEdit { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }

/** Formats the document with the server's formatter. */
export async function formatDocument(view: EditorView): Promise<boolean> {
  const config = view.state.facet(languageServerConfig);
  if (!config || !config.client.has('documentFormattingProvider')) return false;
  syncDocument(view);
  const edits = await config.client.request<TextEdit[] | null>('textDocument/formatting', {
    textDocument: { uri: config.uri },
    options: { tabSize: view.state.tabSize, insertSpaces: true },
  });
  if (!edits?.length) return false;
  const doc = view.state.doc;
  view.dispatch({ changes: edits.map((e) => ({ ...fromRange(doc, e.range), insert: e.newText })), userEvent: 'input.format' });
  return true;
}

export function positionAtCursor(view: EditorView) {
  return toPosition(view.state.doc, view.state.selection.head(view.state.selection.main));
}
```

Register it as a command (see [Writing plugins](plugins.md#commands)) to bind it to a key.

The client API for this:

| Method | Does |
|---|---|
| `request<R>(method, params?, signal?)` | Sends a request. Rejects with a `LanguageServerError` on an error response, a timeout or a closed connection; aborting `signal` cancels it on the server |
| `notify(method, params?)` | Sends a notification |
| `onNotification(method, handler)` | Handles a server notification; returns an unsubscribe function |
| `onRequest(method, handler)` | Answers a server request, such as `workspace/applyEdit` |
| `has(capability)` | Whether the server declared a capability |
| `openDocument`, `changeDocument`, `closeDocument` | Document sync by hand, for documents that aren't in a view |

To declare client capabilities for the features you add (so servers send, for example, completion snippets), pass them in the client's `capabilities` option.

## Positions

LSP positions are a zero-based line and a UTF-16 column, the same units as glyphpad's lines and offsets, so no re-encoding is needed. The client declares `utf-16` as its only position encoding. `toPosition(doc, offset)`, `fromPosition(doc, position)`, `toRange(doc, from, to)` and `fromRange(doc, range)` convert between the two.

## Large files

The demo runs the TypeScript server on a 10 MB generated JavaScript file, and go to definition answers in about a quarter of a second after an edit. Two things keep it that fast, and they apply to any server:

- Sync is incremental. The client sends only the changed ranges, computed from each transaction's change set, never the whole document per keystroke.
- The server should reparse incrementally too. The demo gives TypeScript snapshots with change ranges, so an edit doesn't reparse 10 MB, and checks plain JavaScript for syntax errors only, as VS Code does without `// @ts-check`.

## Try it

Open the [demo](https://mako-taco.github.io/glyphpad/demo/) with the "Code and Unicode sample" or the 10 MB script, hover over identifiers, and Cmd+click (Ctrl+click) or press F12 on one. Introduce a type error to see a diagnostic.
