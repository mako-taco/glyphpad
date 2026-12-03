import { describe, expect, it } from 'vitest';
import { EditorState, TextBuffer } from 'glyphpad';
import { contentChanges, ErrorCodes, fromPosition, LanguageServerClient, LanguageServerError, toPosition, type JsonRpcMessage, type TextDocumentContentChangeEvent, type Transport } from '../src/index.js';

/** An in-memory transport whose far end is a scripted server. */
function pair(server: (m: JsonRpcMessage, reply: (m: JsonRpcMessage) => void) => void): Transport & { sent: JsonRpcMessage[]; push(m: JsonRpcMessage): void; drop(): void } {
  let receive: ((m: JsonRpcMessage) => void) | null = null;
  let onClose: ((e?: Error) => void) | null = null;
  const sent: JsonRpcMessage[] = [];
  const push = (m: JsonRpcMessage): void => void queueMicrotask(() => receive?.(m));
  return {
    sent,
    push,
    drop: () => onClose?.(new Error('gone')),
    send(m) {
      sent.push(m);
      server(m, push);
    },
    onMessage: (h) => (receive = h),
    onClose: (h) => (onClose = h),
    close: () => onClose?.(),
  };
}

/** A server that initializes with `capabilities` and answers `echo` and `fail`. */
function scripted(capabilities: object = { textDocumentSync: 2, hoverProvider: true }) {
  return pair((m, reply) => {
    if (m.method === 'initialize') reply({ jsonrpc: '2.0', id: m.id!, result: { capabilities } });
    else if (m.method === 'echo') reply({ jsonrpc: '2.0', id: m.id!, result: m.params });
    else if (m.method === 'fail') reply({ jsonrpc: '2.0', id: m.id!, error: { code: -32602, message: 'bad params' } });
  });
}

/** Applies LSP incremental changes to a string, in order. */
function applyChanges(text: string, changes: readonly TextDocumentContentChangeEvent[]): string {
  for (const c of changes) {
    if (!c.range) {
      text = c.text;
      continue;
    }
    const doc = TextBuffer.of(text);
    const a = fromPosition(doc, c.range.start);
    const b = fromPosition(doc, c.range.end);
    text = text.slice(0, a) + c.text + text.slice(b);
  }
  return text;
}

describe('positions', () => {
  const doc = TextBuffer.of('ab\n😀x\n\nlast');

  it('round-trips offsets through zero-based lines and UTF-16 columns', () => {
    for (let o = 0; o <= doc.length; o++) expect(fromPosition(doc, toPosition(doc, o))).toBe(o);
    expect(toPosition(doc, 3)).toEqual({ line: 1, character: 0 });
    // The emoji is two UTF-16 code units, as in LSP's default encoding.
    expect(toPosition(doc, 5)).toEqual({ line: 1, character: 2 });
    expect(toPosition(doc, doc.length)).toEqual({ line: 3, character: 4 });
  });

  it('clamps positions past a line end or the last line', () => {
    expect(fromPosition(doc, { line: 0, character: 99 })).toBe(2);
    expect(fromPosition(doc, { line: 9, character: 0 })).toBe(doc.length);
    expect(fromPosition(doc, { line: -1, character: 3 })).toBe(0);
  });

  it('turns a change set into didChange events the server can apply in order', () => {
    const start = EditorState.create({ doc: 'one\ntwo\nthree\nfour' });
    const tr = start.update({
      changes: [
        { from: 0, to: 3, insert: 'ONE' },
        { from: 4, insert: 'new line\n' },
        { from: 8, to: 14, insert: '' },
        { from: start.doc.length, insert: '\nfive' },
      ],
    });
    const events = contentChanges(start.doc, tr.changes);
    expect(applyChanges(start.doc.toString(), events)).toBe(tr.state.doc.toString());
  });

  it('matches the new document over many random edits', () => {
    let state = EditorState.create({ doc: 'function f(a, b) {\n\treturn a + b;\n}\n' });
    let server = state.doc.toString();
    let seed = 7;
    const rand = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let i = 0; i < 300; i++) {
      const len = state.doc.length;
      const specs = [];
      let pos = 0;
      for (let k = rand(3) + 1; k > 0 && pos <= len; k--) {
        const from = pos + rand(Math.max(1, len - pos + 1));
        if (from > len) break;
        const to = Math.min(len, from + rand(4));
        specs.push({ from, to, insert: ['', 'x', '\n', 'ab\ncd', '😀'][rand(5)]! });
        pos = to + 1;
      }
      const tr = state.update({ changes: specs });
      server = applyChanges(server, contentChanges(state.doc, tr.changes));
      state = tr.state;
      expect(server).toBe(state.doc.toString());
    }
  });
});

describe('LanguageServerClient', () => {
  it('initializes, then sends queued messages in order', async () => {
    const t = scripted();
    const client = new LanguageServerClient({ transport: t, rootUri: 'file:///w' });
    client.openDocument('file:///w/a.ts', 'typescript', 'x');
    const echoed = client.request('echo', { n: 1 });
    expect(t.sent.map((m) => m.method)).toEqual(['initialize']);
    const init = await client.ready;
    expect(init.capabilities.hoverProvider).toBe(true);
    expect(await echoed).toEqual({ n: 1 });
    expect(t.sent.map((m) => m.method)).toEqual(['initialize', 'initialized', 'textDocument/didOpen', 'echo']);
    expect(t.sent[0]!.params).toMatchObject({ rootUri: 'file:///w', capabilities: { general: { positionEncodings: ['utf-16'] } } });
    expect(client.syncKind).toBe(2);
    expect(client.has('hoverProvider')).toBe(true);
    expect(client.has('definitionProvider')).toBe(false);
  });

  it('versions document changes and closes documents', async () => {
    const t = scripted();
    const client = new LanguageServerClient({ transport: t });
    await client.ready;
    expect(client.openDocument('file:///a', 'js', '')).toBe(1);
    expect(client.changeDocument('file:///a', [{ text: 'x' }])).toBe(2);
    expect(client.changeDocument('file:///a', [{ text: 'y' }])).toBe(3);
    expect(t.sent.at(-1)!.params).toEqual({ textDocument: { uri: 'file:///a', version: 3 }, contentChanges: [{ text: 'y' }] });
    client.closeDocument('file:///a');
    expect(client.documentVersion('file:///a')).toBe(-1);
    expect(t.sent.at(-1)!.method).toBe('textDocument/didClose');
  });

  it('rejects error responses, timeouts and cancelled requests', async () => {
    const t = scripted();
    const client = new LanguageServerClient({ transport: t, timeout: 20 });
    await client.ready;
    await expect(client.request('fail')).rejects.toMatchObject({ code: -32602, message: 'bad params' });
    await expect(client.request('never')).rejects.toMatchObject({ code: ErrorCodes.Timeout });
    expect(t.sent.at(-1)).toMatchObject({ method: '$/cancelRequest' });
    const ac = new AbortController();
    const p = client.request('never', undefined, ac.signal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(LanguageServerError);
    await expect(p).rejects.toMatchObject({ code: ErrorCodes.RequestCancelled });
  });

  it('answers server requests and reports unhandled ones', async () => {
    const t = scripted();
    const client = new LanguageServerClient({ transport: t });
    await client.ready;
    client.onRequest('custom/ask', (p) => ({ got: p }));
    t.push({ jsonrpc: '2.0', id: 'a', method: 'custom/ask', params: 5 });
    t.push({ jsonrpc: '2.0', id: 'b', method: 'workspace/configuration', params: { items: [{}, {}] } });
    t.push({ jsonrpc: '2.0', id: 'c', method: 'nope' });
    await new Promise((r) => setTimeout(r, 0));
    const answers = t.sent.filter((m) => m.method === undefined).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(answers).toEqual([
      { jsonrpc: '2.0', id: 'a', result: { got: 5 } },
      { jsonrpc: '2.0', id: 'b', result: [null, null] },
      { jsonrpc: '2.0', id: 'c', error: { code: ErrorCodes.MethodNotFound, message: 'unhandled method nope' } },
    ]);
  });

  it('routes diagnostics of open documents', async () => {
    const t = scripted();
    const client = new LanguageServerClient({ transport: t });
    await client.ready;
    client.openDocument('file:///a', 'js', 'x');
    const got: number[] = [];
    client.onDiagnostics('file:///a', (p) => got.push(p.diagnostics.length));
    const diagnostic = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'm' };
    t.push({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 'file:///a', diagnostics: [diagnostic] } });
    t.push({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 'file:///closed', diagnostics: [diagnostic] } });
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual([1]);
    expect(client.diagnostics('file:///a')?.diagnostics).toHaveLength(1);
    expect(client.diagnostics('file:///closed')).toBeUndefined();
  });

  it('fails pending and later requests when the transport goes away', async () => {
    const t = scripted();
    const client = new LanguageServerClient({ transport: t, log: () => undefined });
    await client.ready;
    const p = client.request('never');
    t.drop();
    await expect(p).rejects.toMatchObject({ code: ErrorCodes.ConnectionClosed });
    await expect(client.request('echo')).rejects.toMatchObject({ code: ErrorCodes.ConnectionClosed });
    expect(client.closed).toBe(true);
  });

  it('rejects ready when the server refuses to initialize', async () => {
    const t = pair((m, reply) => reply({ jsonrpc: '2.0', id: m.id!, error: { code: -32603, message: 'no' } }));
    const client = new LanguageServerClient({ transport: t });
    await expect(client.ready).rejects.toMatchObject({ message: 'no' });
    await expect(client.request('echo')).rejects.toMatchObject({ message: 'no' });
  });
});
