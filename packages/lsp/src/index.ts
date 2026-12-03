// @glyphpad/lsp: plug existing language servers into glyphpad over the Language Server Protocol.
// A `LanguageServerClient` speaks JSON-RPC over a pluggable `Transport` (a Web Worker, a WebSocket,
// a MessagePort); `languageServer` connects a view's document to it.
export { ErrorCodes, LanguageServerClient, LanguageServerError, type LanguageServerClientConfig } from './client.js';
export {
  diagnosticsOf,
  findDefinition,
  GO_TO_DEFINITION,
  goToDefinition,
  languageServer,
  languageServerConfig,
  markdownNodes,
  revealRange,
  syncDocument,
  type DocumentDiagnostic,
  type LanguageServerConfig,
  type SeverityName,
} from './extension.js';
export { contentChanges, fromPosition, fromRange, toPosition, toRange } from './position.js';
export {
  DiagnosticSeverity,
  TextDocumentSyncKind,
  type Diagnostic,
  type Hover,
  type InitializeResult,
  type Location,
  type LocationLink,
  type MarkedString,
  type MarkupContent,
  type Position,
  type PublishDiagnosticsParams,
  type Range,
  type ServerCapabilities,
  type TextDocumentContentChangeEvent,
} from './protocol.js';
export { messagePortTransport, webSocketTransport, workerTransport, type JsonRpcMessage, type MessageEndpoint, type Transport, type WorkerTransportOptions } from './transport.js';
