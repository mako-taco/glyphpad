// A TypeScript/JavaScript language server that runs in a Web Worker: the TypeScript compiler's
// LanguageService behind `vscode-languageserver`, the library most language servers are built on,
// speaking LSP over postMessage. It knows the documents the client opens, the extra files the client
// passes as `initializationOptions.files` (URI to text) and the bundled standard library .d.ts files.
import {
  BrowserMessageReader,
  BrowserMessageWriter,
  createConnection,
  type Definition,
  DiagnosticSeverity,
  type Diagnostic,
  type Hover,
  MarkupKind,
  type Range,
  TextDocuments,
  TextDocumentSyncKind,
} from 'vscode-languageserver/browser';
import { TextDocument } from 'vscode-languageserver-textdocument';
import ts from 'typescript-6';
import libFiles from 'virtual:typescript-libs';

interface InitOptions {
  /** Extra files by URI, e.g. ambient declarations for the modules a document imports. */
  readonly files?: Record<string, string>;
}

const scope = self as unknown as ConstructorParameters<typeof BrowserMessageReader>[0];
const connection = createConnection(new BrowserMessageReader(scope), new BrowserMessageWriter(scope));
const documents = new TextDocuments(TextDocument);

const LIB_DIR = '/';
const extraFiles = new Map<string, string>();
const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  // JavaScript gets syntax errors only, as in VS Code without `// @ts-check`: type errors in plain JS
  // are mostly implicit anys, and checking a 10 MB file takes seconds the worker can't answer in.
  allowJs: true,
  checkJs: false,
  noEmit: true,
  skipLibCheck: true,
};

function uriToFile(uri: string): string {
  return decodeURIComponent(uri.replace(/^file:\/\//, ''));
}

function fileToUri(file: string): string {
  return `file://${encodeURI(file)}`;
}

function openDocument(file: string): TextDocument | undefined {
  return documents.get(fileToUri(file));
}

function fileText(file: string): string | undefined {
  const doc = openDocument(file);
  if (doc) return doc.getText();
  if (extraFiles.has(file)) return extraFiles.get(file);
  if (file.startsWith(LIB_DIR)) return libFiles[file.slice(LIB_DIR.length)];
  return undefined;
}

/**
 * A document snapshot that tells TypeScript what changed since the previous one, so an edit in a
 * 10 MB file reparses only the statements around it instead of the whole file.
 */
class Snapshot implements ts.IScriptSnapshot {
  constructor(readonly text: string) {}
  getText(start: number, end: number): string {
    return this.text.slice(start, end);
  }
  getLength(): number {
    return this.text.length;
  }
  getChangeRange(old: ts.IScriptSnapshot): ts.TextChangeRange | undefined {
    if (!(old instanceof Snapshot)) return undefined;
    const a = old.text;
    const b = this.text;
    const max = Math.min(a.length, b.length);
    let start = 0;
    while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
    let end = 0;
    while (end < max - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++;
    return ts.createTextChangeRange(ts.createTextSpan(start, a.length - end - start), b.length - end - start);
  }
}

/** The snapshot of each open document's current version. */
const snapshots = new Map<string, { version: number; snapshot: Snapshot }>();

function snapshotOf(file: string): ts.IScriptSnapshot | undefined {
  const doc = openDocument(file);
  if (doc) {
    let s = snapshots.get(file);
    if (s?.version !== doc.version) snapshots.set(file, (s = { version: doc.version, snapshot: new Snapshot(doc.getText()) }));
    return s.snapshot;
  }
  const text = fileText(file);
  return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
}

const host: ts.LanguageServiceHost = {
  getCompilationSettings: () => options,
  getScriptFileNames: () => [...documents.keys().map(uriToFile), ...extraFiles.keys()],
  getScriptVersion: (file) => String(openDocument(file)?.version ?? 0),
  getScriptSnapshot: snapshotOf,
  getCurrentDirectory: () => '/',
  getDefaultLibFileName: (o) => LIB_DIR + ts.getDefaultLibFileName(o),
  fileExists: (file) => fileText(file) !== undefined,
  readFile: (file) => fileText(file),
  directoryExists: () => true,
  getDirectories: () => [],
  useCaseSensitiveFileNames: () => true,
};
const service = ts.createLanguageService(host, ts.createDocumentRegistry());

/** A text span of any file the program knows as an LSP range. */
function spanRange(file: string, start: number, length: number): Range | null {
  const doc = openDocument(file);
  if (doc) return { start: doc.positionAt(start), end: doc.positionAt(start + length) };
  const sf = service.getProgram()?.getSourceFile(file);
  if (!sf) return null;
  return { start: sf.getLineAndCharacterOfPosition(start), end: sf.getLineAndCharacterOfPosition(start + length) };
}

function severity(category: ts.DiagnosticCategory): DiagnosticSeverity {
  switch (category) {
    case ts.DiagnosticCategory.Error:
      return DiagnosticSeverity.Error;
    case ts.DiagnosticCategory.Warning:
      return DiagnosticSeverity.Warning;
    case ts.DiagnosticCategory.Suggestion:
      return DiagnosticSeverity.Hint;
    default:
      return DiagnosticSeverity.Information;
  }
}

function validate(doc: TextDocument): void {
  const file = uriToFile(doc.uri);
  const version = doc.version;
  const diagnostics: Diagnostic[] = [];
  for (const d of [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)]) {
    if (d.start === undefined) continue;
    diagnostics.push({
      range: { start: doc.positionAt(d.start), end: doc.positionAt(d.start + (d.length ?? 0)) },
      severity: severity(d.category),
      code: d.code,
      source: 'ts',
      message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
    });
  }
  void connection.sendDiagnostics({ uri: doc.uri, version, diagnostics });
}

// Diagnostics wait for a pause in typing; a newer change restarts the wait.
const pending = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleValidation(doc: TextDocument): void {
  clearTimeout(pending.get(doc.uri));
  pending.set(
    doc.uri,
    setTimeout(() => {
      pending.delete(doc.uri);
      const current = documents.get(doc.uri);
      if (current) validate(current);
    }, 200),
  );
}

connection.onInitialize((params) => {
  const init = (params.initializationOptions ?? {}) as InitOptions;
  for (const [uri, text] of Object.entries(init.files ?? {})) extraFiles.set(uriToFile(uri), text);
  return {
    capabilities: {
      positionEncoding: 'utf-16',
      textDocumentSync: TextDocumentSyncKind.Incremental,
      hoverProvider: true,
      definitionProvider: true,
    },
    serverInfo: { name: 'glyphpad-demo-typescript', version: ts.version },
  };
});

documents.onDidChangeContent((e) => scheduleValidation(e.document));
documents.onDidClose((e) => {
  clearTimeout(pending.get(e.document.uri));
  snapshots.delete(uriToFile(e.document.uri));
  void connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

connection.onHover(({ textDocument, position }): Hover | null => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const info = service.getQuickInfoAtPosition(uriToFile(doc.uri), doc.offsetAt(position));
  if (!info) return null;
  const parts = ['```typescript\n' + ts.displayPartsToString(info.displayParts) + '\n```'];
  const docs = ts.displayPartsToString(info.documentation);
  if (docs) parts.push(docs);
  for (const tag of info.tags ?? []) parts.push(`*@${tag.name}*${tag.text ? ` ${ts.displayPartsToString(tag.text)}` : ''}`);
  return {
    contents: { kind: MarkupKind.Markdown, value: parts.join('\n\n') },
    range: { start: doc.positionAt(info.textSpan.start), end: doc.positionAt(info.textSpan.start + info.textSpan.length) },
  };
});

connection.onDefinition(({ textDocument, position }): Definition | null => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const defs = service.getDefinitionAtPosition(uriToFile(doc.uri), doc.offsetAt(position)) ?? [];
  const out = [];
  for (const d of defs) {
    const range = spanRange(d.fileName, d.textSpan.start, d.textSpan.length);
    if (range) out.push({ uri: fileToUri(d.fileName), range });
  }
  return out.length ? out : null;
});

documents.listen(connection);
connection.listen();
