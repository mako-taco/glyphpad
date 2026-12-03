// Transports carry JSON-RPC messages between the client and a language server. The client only
// needs `send`, `onMessage` and `close`, so a host can plug in anything that moves objects: a Web
// Worker (the server runs off the main thread, in the page), a WebSocket (the server runs in another
// process, behind a bridge), a MessagePort (a SharedWorker, an iframe), or an in-memory pair in tests.

/** A JSON-RPC 2.0 request, response or notification. */
export interface JsonRpcMessage {
  readonly jsonrpc: '2.0';
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface Transport {
  /** Sends one message. Messages sent before the transport is ready are queued by the transport. */
  send(message: JsonRpcMessage): void;
  /** Registers the receiver of every incoming message; called once by the client. */
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  /** Registers a callback for the transport going away (the worker crashed, the socket closed). */
  onClose?(handler: (error?: Error) => void): void;
  /** Closes the channel and frees what the transport owns (terminates its worker, closes its socket). */
  close(): void;
}

/** Anything with `postMessage` and `message` events: a Worker, a MessagePort, a DedicatedWorkerGlobalScope. */
export interface MessageEndpoint {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

/**
 * @cold A transport over a `postMessage` endpoint. Messages travel as structured-clone objects, which
 * is what `vscode-languageserver/browser`'s `BrowserMessageReader` / `BrowserMessageWriter` expect.
 */
export function messagePortTransport(endpoint: MessageEndpoint, options: { readonly onClose?: () => void } = {}): Transport {
  let receive: ((m: JsonRpcMessage) => void) | null = null;
  const closeHandlers: ((error?: Error) => void)[] = [];
  const listener = (e: MessageEvent): void => receive?.(e.data as JsonRpcMessage);
  endpoint.addEventListener('message', listener);
  (endpoint as Partial<MessagePort>).start?.();
  let closed = false;
  return {
    send: (m) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker or port, not a window
      if (!closed) endpoint.postMessage(m);
    },
    onMessage: (h) => (receive = h),
    onClose: (h) => void closeHandlers.push(h),
    close: () => {
      if (closed) return;
      closed = true;
      endpoint.removeEventListener('message', listener);
      options.onClose?.();
      for (const h of closeHandlers) h();
    },
  };
}

export interface WorkerTransportOptions {
  /** Passed to `new Worker` when the transport creates the worker. Default `{ type: 'module' }`. */
  readonly workerOptions?: WorkerOptions;
  /** Terminate the worker on `close()`. Default true when the transport created it, false otherwise. */
  readonly terminate?: boolean;
}

/**
 * @cold A transport to a language server running in a Web Worker: give it the worker's script URL
 * (it creates a module worker) or a Worker you created. An error inside the worker that reaches its
 * top level closes the transport.
 */
export function workerTransport(worker: Worker | URL | string, options: WorkerTransportOptions = {}): Transport {
  const created = typeof worker === 'string' || worker instanceof URL;
  const w = created ? new Worker(worker, options.workerOptions ?? { type: 'module' }) : worker;
  const terminate = options.terminate ?? created;
  const onError = (e: ErrorEvent): void => {
    e.preventDefault();
    fail(new Error(`language server worker failed: ${e.message || 'unknown error'}`));
  };
  w.addEventListener('error', onError);
  const t = messagePortTransport(w, {
    onClose: () => {
      w.removeEventListener('error', onError);
      if (terminate) w.terminate();
    },
  });
  let failure: Error | undefined;
  const closeHandlers: ((error?: Error) => void)[] = [];
  t.onClose?.(() => {
    for (const h of closeHandlers) h(failure);
  });
  function fail(error: Error): void {
    failure = error;
    t.close();
  }
  return { send: t.send, onMessage: t.onMessage, onClose: (h) => void closeHandlers.push(h), close: t.close };
}

/**
 * @cold A transport over a WebSocket, one JSON message per frame (the framing of `vscode-ws-jsonrpc`
 * and most LSP-over-WebSocket bridges, which pipe a server's stdio to the socket). Messages sent
 * before the socket opens are queued.
 */
export function webSocketTransport(socket: WebSocket | URL | string, protocols?: string | string[]): Transport {
  const ws = typeof socket === 'string' || socket instanceof URL ? new WebSocket(socket, protocols) : socket;
  let queue: string[] | null = ws.readyState === 0 ? [] : null;
  let receive: ((m: JsonRpcMessage) => void) | null = null;
  const closeHandlers: ((error?: Error) => void)[] = [];
  let closed = false;
  ws.addEventListener('open', () => {
    const q = queue;
    queue = null;
    if (q) for (const s of q) ws.send(s);
  });
  ws.addEventListener('message', (e: MessageEvent) => {
    if (typeof e.data !== 'string') return;
    let m: JsonRpcMessage;
    try {
      m = JSON.parse(e.data) as JsonRpcMessage;
    } catch {
      return;
    }
    receive?.(m);
  });
  ws.addEventListener('close', (e: CloseEvent) => {
    if (closed) return;
    closed = true;
    const error = e.wasClean ? undefined : new Error(`language server socket closed (${e.code}${e.reason ? `: ${e.reason}` : ''})`);
    for (const h of closeHandlers) h(error);
  });
  return {
    send: (m) => {
      if (closed) return;
      const s = JSON.stringify(m);
      if (queue) queue.push(s);
      else ws.send(s);
    },
    onMessage: (h) => (receive = h),
    onClose: (h) => void closeHandlers.push(h),
    close: () => {
      if (closed) return;
      closed = true;
      ws.close();
      for (const h of closeHandlers) h();
    },
  };
}
