// The subset of the Language Server Protocol (3.17) this package speaks. Positions count UTF-16
// code units, the encoding every server supports and the one JavaScript strings (and glyphpad's
// document offsets) use, so no conversion is needed inside a line.

/** A zero-based line and UTF-16 column. */
export interface Position {
  readonly line: number;
  readonly character: number;
}

export interface Range {
  readonly start: Position;
  readonly end: Position;
}

export interface Location {
  readonly uri: string;
  readonly range: Range;
}

export interface LocationLink {
  readonly originSelectionRange?: Range;
  readonly targetUri: string;
  readonly targetRange: Range;
  readonly targetSelectionRange: Range;
}

export interface TextDocumentContentChangeEvent {
  readonly range?: Range;
  readonly text: string;
}

export const DiagnosticSeverity = { Error: 1, Warning: 2, Information: 3, Hint: 4 } as const;
export type DiagnosticSeverity = (typeof DiagnosticSeverity)[keyof typeof DiagnosticSeverity];

export interface Diagnostic {
  readonly range: Range;
  readonly severity?: DiagnosticSeverity;
  readonly code?: number | string;
  readonly source?: string;
  readonly message: string;
}

export interface PublishDiagnosticsParams {
  readonly uri: string;
  readonly version?: number;
  readonly diagnostics: readonly Diagnostic[];
}

export interface MarkupContent {
  readonly kind: 'plaintext' | 'markdown';
  readonly value: string;
}

/** Deprecated in LSP but still sent by some servers. */
export type MarkedString = string | { readonly language: string; readonly value: string };

export interface Hover {
  readonly contents: MarkupContent | MarkedString | readonly MarkedString[];
  readonly range?: Range;
}

export const TextDocumentSyncKind = { None: 0, Full: 1, Incremental: 2 } as const;
export type TextDocumentSyncKind = (typeof TextDocumentSyncKind)[keyof typeof TextDocumentSyncKind];

/** What the server said it can do in its `initialize` result. Only the fields this package reads are typed. */
export interface ServerCapabilities {
  readonly positionEncoding?: string;
  readonly textDocumentSync?: TextDocumentSyncKind | { readonly openClose?: boolean; readonly change?: TextDocumentSyncKind };
  readonly hoverProvider?: boolean | object;
  readonly definitionProvider?: boolean | object;
  readonly [capability: string]: unknown;
}

export interface InitializeResult {
  readonly capabilities: ServerCapabilities;
  readonly serverInfo?: { readonly name: string; readonly version?: string };
}
