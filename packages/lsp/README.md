# @glyphpad/lsp

Plug existing language servers into glyphpad over the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/). Built only on glyphpad's public API. The full guide is [docs/guide/language-servers.md](../../docs/guide/language-servers.md).

- **Document sync**: `didOpen`, incremental `didChange` from the transaction's change set (full text when the server asks for it), `didClose`.
- **Diagnostics**: squiggles by severity, drawn in a render layer, mapped through edits until the server publishes again; listed in the hover tooltip.
- **Hover**: `glyphpad/tooltip`'s `hoverTooltip`, with a small markdown renderer (or your own `render`).
- **Go to definition**: the `lsp.goToDefinition` command (bind it to F12) and Cmd+click on macOS, Ctrl+click elsewhere, with the word underlined while the modifier is held. Definitions in other documents go to your `openLocation` hook.

## Transports

The client needs only something that moves JSON-RPC messages, so the server can run wherever suits it:

| Transport | Server runs | Notes |
|---|---|---|
| `workerTransport(url \| worker)` | In a Web Worker, off the main thread | Messages are structured-clone objects, the framing of `vscode-languageserver/browser` (`BrowserMessageReader`/`BrowserMessageWriter`). |
| `webSocketTransport(url \| socket)` | In another process, behind a WebSocket bridge | One JSON message per frame, as `vscode-ws-jsonrpc` and most stdio-to-socket bridges send. Messages are queued until the socket opens. |
| `messagePortTransport(port)` | A SharedWorker, an iframe, anything with `postMessage` | |

A `Transport` is `{ send, onMessage, onClose?, close }`; write your own for anything else.

## Use

```ts
import { LanguageServerClient, languageServer, workerTransport } from '@glyphpad/lsp';

const client = new LanguageServerClient({
  transport: workerTransport(new URL('./typescript-server.worker.js', import.meta.url)),
  rootUri: 'file:///project',
});

const state = EditorState.create({
  doc,
  extensions: [
    basicSetup,
    languageServer({
      client,
      uri: 'file:///project/src/main.ts',
      languageId: 'typescript',
      openLocation: (location, view) => openFile(location.uri).then((v) => revealRange(v, location.range)),
    }),
  ],
});
```

One client serves any number of views, each with its own URI. `client.shutdown()` stops the server.

The demo (`apps/demo/src/lsp/typescript-server.worker.ts`) shows a complete worker server: TypeScript's LanguageService behind `vscode-languageserver/browser`, with diagnostics, hover and definitions.

## Positions

LSP positions are zero-based lines and UTF-16 columns, the same units as glyphpad's document offsets; `toPosition`, `fromPosition`, `toRange` and `fromRange` convert. The client declares `utf-16` as its only position encoding.
