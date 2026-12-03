// The glyphpad/lang-textmate worker (plan §16): vscode-textmate with the oniguruma WASM, bundled
// into one self-contained module worker. The WASM is fetched from the URL the main thread sends.

import { createOnigScanner, createOnigString, loadWASM } from 'vscode-oniguruma';
import { TextMateSession } from './textmate/session.js';
import type { ToWorker } from './textmate/protocol.js';

/** Work per slice before yielding to incoming edits. */
const SLICE_MS = 8;

declare const self: {
  addEventListener(type: 'message', listener: (e: { data: ToWorker }) => void): void;
  postMessage(msg: unknown, transfer: Transferable[]): void;
};

let scheduled = false;

const session = new TextMateSession(
  (msg, transfer) => self.postMessage(msg, transfer),
  async (url) => {
    // Loaded once per worker; a Response compiles while it streams in.
    await loadWASM(await fetch(url));
    return { createOnigScanner, createOnigString };
  },
  wake,
);

function wake(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(run, 0);
}

function run(): void {
  scheduled = false;
  if (session.step(performance.now() + SLICE_MS)) wake();
}

self.addEventListener('message', (e) => session.handle(e.data));
