import type { InitializeResult, PublishDiagnosticsParams, ServerCapabilities, TextDocumentContentChangeEvent } from './protocol.js';
import { TextDocumentSyncKind } from './protocol.js';
import type { JsonRpcMessage, Transport } from './transport.js';

// The client side of one language server connection: JSON-RPC requests and notifications over a
// transport, the initialize handshake, and the open documents. Editor extensions
// (`languageServer`) talk to the server only through a client, so several views share one server.

/** A JSON-RPC error response from the server, or a request that failed on this side. */
export class LanguageServerError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'LanguageServerError';
  }
}

/** JSON-RPC and LSP error codes the client produces or recognizes. */
export const ErrorCodes = {
  MethodNotFound: -32601,
  InternalError: -32603,
  /** The request was cancelled (LSP `RequestCancelled`). */
  RequestCancelled: -32800,
  /** The content changed while the server computed the result (LSP `ContentModified`). */
  ContentModified: -32801,
  /** Client-side: no answer within `timeout`. */
  Timeout: -32099,
  /** Client-side: the connection closed before the answer. */
  ConnectionClosed: -32098,
} as const;

export interface LanguageServerClientConfig {
  readonly transport: Transport;
  /** `rootUri` of the initialize request. Default null (no workspace folder). */
  readonly rootUri?: string | null;
  readonly workspaceFolders?: readonly { readonly uri: string; readonly name: string }[] | null;
  /** Server-specific options sent with `initialize`. */
  readonly initializationOptions?: unknown;
  /** Client capabilities merged over the ones this package declares (shallowly, per top-level key). */
  readonly capabilities?: Record<string, unknown>;
  /** Milliseconds before a request is given up (and cancelled on the server). Default 10000; 0 waits forever. */
  readonly timeout?: number;
  /** Server log and show-message notifications. Default: `console.debug` for logs, `console.warn` for errors. */
  readonly log?: (type: 'error' | 'warning' | 'info' | 'log', message: string) => void;
}

type RequestHandler = (params: unknown) => unknown;
type NotificationHandler = (params: unknown) => void;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const LOG_TYPES = ['error', 'error', 'warning', 'info', 'log'] as const;

/** What the client declares in `initialize`: the features the editor extensions implement. */
const CLIENT_CAPABILITIES = {
  general: { positionEncodings: ['utf-16'] },
  textDocument: {
    synchronization: { dynamicRegistration: false, willSave: false, willSaveWaitUntil: false, didSave: false },
    hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
    definition: { dynamicRegistration: false, linkSupport: true },
    publishDiagnostics: { relatedInformation: false, versionSupport: true, tagSupport: { valueSet: [1, 2] } },
  },
  window: { workDoneProgress: false },
  workspace: { configuration: false, workspaceFolders: false },
};

/**
 * @cold A connection to one language server. It initializes on construction; `ready` settles with
 * the server's answer. Requests and notifications made before that are sent once it's ready, in order.
 */
export class LanguageServerClient {
  /** Settles with the server's `initialize` result; rejects when the handshake fails. */
  readonly ready: Promise<InitializeResult>;
  /** The server's capabilities once `ready`, else null. */
  capabilities: ServerCapabilities | null = null;
  /** The transport closed (or `shutdown` ran); every later request rejects. */
  closed = false;

  private readonly _transport: Transport;
  private readonly _timeout: number;
  private readonly _log: NonNullable<LanguageServerClientConfig['log']>;
  private _nextId = 0;
  private readonly _pending = new Map<number | string, Pending>();
  private readonly _requestHandlers = new Map<string, RequestHandler>();
  private readonly _notificationHandlers = new Map<string, NotificationHandler[]>();
  private _initialized = false;
  private readonly _diagnostics = new Map<string, PublishDiagnosticsParams>();
  private readonly _diagnosticListeners = new Map<string, Set<(p: PublishDiagnosticsParams) => void>>();
  private readonly _versions = new Map<string, number>();

  constructor(config: LanguageServerClientConfig) {
    this._transport = config.transport;
    this._timeout = config.timeout ?? 10_000;
    this._log =
      config.log ??
      ((type, message) => {
        if (type === 'error') console.warn(`[language server] ${message}`);
        else console.debug(`[language server] ${message}`);
      });
    this._transport.onMessage((m) => this._receive(m));
    this._transport.onClose?.((error) => this._onClosed(error));

    // Requests servers commonly send; they get harmless answers unless the host replaces them.
    this.onRequest('workspace/configuration', (p) => ((p as { items?: unknown[] }).items ?? []).map(() => null));
    this.onRequest('client/registerCapability', () => null);
    this.onRequest('client/unregisterCapability', () => null);
    this.onRequest('window/workDoneProgress/create', () => null);
    this.onRequest('window/showMessageRequest', () => null);
    this.onRequest('workspace/workspaceFolders', () => config.workspaceFolders ?? null);
    this.onNotification('window/logMessage', (p) => {
      const { type, message } = p as { type: number; message: string };
      this._log(LOG_TYPES[type] ?? 'log', message);
    });
    this.onNotification('window/showMessage', (p) => {
      const { type, message } = p as { type: number; message: string };
      this._log(LOG_TYPES[type] ?? 'info', message);
    });
    this.onNotification('textDocument/publishDiagnostics', (p) => this._publishDiagnostics(p as PublishDiagnosticsParams));

    const capabilities = { ...CLIENT_CAPABILITIES, ...config.capabilities };
    this.ready = this._call<InitializeResult>('initialize', {
      processId: null,
      clientInfo: { name: 'glyphpad' },
      locale: globalThis.navigator?.language,
      rootUri: config.rootUri ?? null,
      workspaceFolders: config.workspaceFolders ?? null,
      initializationOptions: config.initializationOptions,
      capabilities,
    }).then((result) => {
      this.capabilities = result.capabilities ?? {};
      this._send({ jsonrpc: '2.0', method: 'initialized', params: {} });
      this._initialized = true;
      return result;
    });
    // A failed handshake surfaces through `ready` and every request; don't report it as unhandled here.
    this.ready.catch(() => undefined);
  }

  /** How the server wants document changes: none, the full text, or incremental ranges. */
  get syncKind(): TextDocumentSyncKind {
    const s = this.capabilities?.textDocumentSync;
    if (s === undefined) return TextDocumentSyncKind.None;
    return typeof s === 'number' ? s : (s.change ?? TextDocumentSyncKind.None);
  }

  /** Whether the server provides `capability` (e.g. `hoverProvider`), once ready. */
  has(capability: keyof ServerCapabilities): boolean {
    const c = this.capabilities?.[capability];
    return c !== undefined && c !== null && c !== false;
  }

  /**
   * Sends a request once the client is ready. Rejects with a `LanguageServerError` on an error
   * response, a timeout or a closed connection; aborting `signal` cancels it on the server.
   */
  request<R = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<R> {
    if (this._initialized) return this._call<R>(method, params, signal);
    return this.ready.then(() => this._call<R>(method, params, signal));
  }

  /** Sends a notification once the client is ready. */
  notify(method: string, params?: unknown): void {
    const m: JsonRpcMessage = { jsonrpc: '2.0', method, params };
    if (this._initialized) this._send(m);
    else void this.ready.then(() => this._send(m), () => undefined);
  }

  /** Answers server-to-client requests for `method`; the handler may return a promise. Replaces any previous handler. */
  onRequest(method: string, handler: RequestHandler): void {
    this._requestHandlers.set(method, handler);
  }

  /** Listens for server notifications; returns the unsubscribe function. */
  onNotification(method: string, handler: NotificationHandler): () => void {
    let list = this._notificationHandlers.get(method);
    if (!list) this._notificationHandlers.set(method, (list = []));
    list.push(handler);
    return () => {
      const i = list.indexOf(handler);
      if (i >= 0) list.splice(i, 1);
    };
  }

  // --- Documents ---------------------------------------------------------------------------------

  /** Opens a document on the server (`textDocument/didOpen`); returns its version (1). */
  openDocument(uri: string, languageId: string, text: string): number {
    this._versions.set(uri, 1);
    this.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } });
    return 1;
  }

  /** Sends changes to an open document, in order (`textDocument/didChange`); returns the new version. */
  changeDocument(uri: string, changes: readonly TextDocumentContentChangeEvent[]): number {
    const version = (this._versions.get(uri) ?? 0) + 1;
    this._versions.set(uri, version);
    this.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: changes });
    return version;
  }

  /** Closes a document (`textDocument/didClose`) and forgets its diagnostics. */
  closeDocument(uri: string): void {
    if (!this._versions.delete(uri)) return;
    this._diagnostics.delete(uri);
    this.notify('textDocument/didClose', { textDocument: { uri } });
  }

  /** The version last sent for `uri`, or -1 when it isn't open. */
  documentVersion(uri: string): number {
    return this._versions.get(uri) ?? -1;
  }

  /** The latest diagnostics the server published for `uri`. */
  diagnostics(uri: string): PublishDiagnosticsParams | undefined {
    return this._diagnostics.get(uri);
  }

  /** Calls `fn` with every diagnostics publication for `uri`; returns the unsubscribe function. */
  onDiagnostics(uri: string, fn: (params: PublishDiagnosticsParams) => void): () => void {
    let set = this._diagnosticListeners.get(uri);
    if (!set) this._diagnosticListeners.set(uri, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  }

  /** Asks the server to shut down and exit, then closes the transport. */
  async shutdown(): Promise<void> {
    if (this.closed) return;
    try {
      await this.request('shutdown', undefined);
      this._send({ jsonrpc: '2.0', method: 'exit' });
    } catch {
      // A server that won't answer gets its transport closed anyway.
    }
    this._transport.close();
    this._onClosed();
  }

  // --- JSON-RPC ----------------------------------------------------------------------------------

  private _call<R>(method: string, params: unknown, signal?: AbortSignal): Promise<R> {
    if (this.closed) return Promise.reject(new LanguageServerError('language server connection is closed', ErrorCodes.ConnectionClosed));
    if (signal?.aborted) return Promise.reject(new LanguageServerError('request cancelled', ErrorCodes.RequestCancelled));
    const id = ++this._nextId;
    return new Promise<R>((resolve, reject) => {
      const cancel = (error: LanguageServerError): void => {
        if (!this._pending.delete(id)) return;
        clearTimeout(entry.timer);
        this._send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } });
        reject(error);
      };
      const entry: Pending = {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(v as R);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
        timer: this._timeout > 0 ? setTimeout(() => cancel(new LanguageServerError(`${method} timed out after ${this._timeout} ms`, ErrorCodes.Timeout)), this._timeout) : undefined,
      };
      const onAbort = (): void => cancel(new LanguageServerError('request cancelled', ErrorCodes.RequestCancelled));
      signal?.addEventListener('abort', onAbort, { once: true });
      this._pending.set(id, entry);
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private _send(m: JsonRpcMessage): void {
    if (!this.closed) this._transport.send(m);
  }

  private _receive(m: JsonRpcMessage): void {
    if (m.method !== undefined) {
      if (m.id !== undefined && m.id !== null) this._answer(m.id, m.method, m.params);
      else for (const h of this._notificationHandlers.get(m.method) ?? []) this._guard(() => h(m.params), m.method);
      return;
    }
    if (m.id === undefined || m.id === null) return;
    const p = this._pending.get(m.id);
    if (!p) return;
    this._pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new LanguageServerError(m.error.message, m.error.code, m.error.data));
    else p.resolve(m.result ?? null);
  }

  private _answer(id: number | string, method: string, params: unknown): void {
    const h = this._requestHandlers.get(method);
    if (!h) {
      this._send({ jsonrpc: '2.0', id, error: { code: ErrorCodes.MethodNotFound, message: `unhandled method ${method}` } });
      return;
    }
    Promise.resolve()
      .then(() => h(params))
      .then(
        (result) => this._send({ jsonrpc: '2.0', id, result: result ?? null }),
        (e: unknown) => this._send({ jsonrpc: '2.0', id, error: { code: ErrorCodes.InternalError, message: e instanceof Error ? e.message : String(e) } }),
      );
  }

  private _guard(fn: () => void, context: string): void {
    try {
      fn();
    } catch (e) {
      this._log('error', `${context} handler failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private _publishDiagnostics(p: PublishDiagnosticsParams): void {
    if (!this._versions.has(p.uri)) return;
    this._diagnostics.set(p.uri, p);
    for (const fn of this._diagnosticListeners.get(p.uri) ?? []) this._guard(() => fn(p), 'publishDiagnostics');
  }

  private _onClosed(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (error) this._log('error', error.message);
    const err = new LanguageServerError(error ? error.message : 'language server connection closed', ErrorCodes.ConnectionClosed);
    for (const p of this._pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this._pending.clear();
  }
}
