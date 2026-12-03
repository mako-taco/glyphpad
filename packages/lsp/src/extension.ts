import {
  type CommandInfo,
  type CommandTarget,
  commands,
  Decoration,
  type EditorView,
  type Extension,
  Facet,
  type LayerSink,
  type RangeSet,
  type TextBuffer,
  type ViewUpdate,
  ViewPlugin,
  cellColumnAt,
  detectPlatform,
  lineColumns,
  parseColor,
  renderLayer,
} from 'glyphpad';
import { hoverTooltip, type Tooltip, tooltipBox } from 'glyphpad/tooltip';
import type { LanguageServerClient } from './client.js';
import { contentChanges, fromRange, toPosition } from './position.js';
import { type Diagnostic, DiagnosticSeverity, type Hover, type Location, type LocationLink, type MarkedString, type PublishDiagnosticsParams, type Range, TextDocumentSyncKind } from './protocol.js';

// Editor extensions over a LanguageServerClient: document sync, diagnostics drawn as squiggles,
// hover tooltips and go-to-definition (a command, and Cmd/Ctrl+click). All of it is built on the
// public plugin API: a view plugin per feature, a render layer for the squiggles, `hoverTooltip`
// for the tooltip and `commands` for the command.

export type SeverityName = 'error' | 'warning' | 'info' | 'hint';

export interface LanguageServerConfig {
  readonly client: LanguageServerClient;
  /** The document's URI on the server, e.g. `file:///project/src/main.ts`. */
  readonly uri: string;
  /** The LSP language id, e.g. `typescript`, `javascript`, `python`. */
  readonly languageId: string;
  /** Hover tooltips. Default true. */
  readonly hover?: boolean | { readonly delay?: number; readonly render?: (hover: Hover, view: EditorView) => Node | null };
  /** Diagnostics as squiggles (and in the hover tooltip). Default true. `colors` are CSS hex colors by severity. */
  readonly diagnostics?: boolean | { readonly colors?: Partial<Record<SeverityName, string>> };
  /**
   * Go-to-definition: the `lsp.goToDefinition` command, and a click with a modifier (with the
   * word under the pointer underlined while the modifier is held). `'mod'` (the default) is Cmd on
   * macOS and Ctrl elsewhere; false turns the click off and leaves the command.
   */
  readonly definitionClick?: 'mod' | 'alt' | false;
  /**
   * Called when a definition is in another document (go-to-definition jumps within this one
   * itself). The host opens it, e.g. by switching the view to that document and calling `revealRange`.
   */
  readonly openLocation?: (location: Location, view: EditorView) => void;
}

/** The configuration of the view's document; `languageServer` provides it. */
export const languageServerConfig = Facet.define<LanguageServerConfig, LanguageServerConfig | null>({
  name: 'languageServerConfig',
  combine: (values) => values[0] ?? null,
});

/** Id of the go-to-definition command. */
export const GO_TO_DEFINITION = 'lsp.goToDefinition';

const DEFAULT_COLORS: Record<SeverityName, string> = { error: '#e51400', warning: '#bf8803', info: '#1a85ff', hint: '#00000000' };
const SEVERITY_NAMES: readonly SeverityName[] = ['error', 'error', 'warning', 'info', 'hint'];

// --- Document sync -------------------------------------------------------------------------------

class DocumentSync {
  /** The document the server has; null when not open. */
  private _synced: TextBuffer | null = null;
  private _config: LanguageServerConfig | null = null;

  constructor(private readonly _view: EditorView) {
    this._open(_view.state.facet(languageServerConfig));
  }

  update(u: ViewUpdate): void {
    const config = u.state.facet(languageServerConfig);
    if (config !== this._config) {
      this._close();
      this._open(config);
      return;
    }
    const c = this._config;
    if (!c || this._synced === null || this._synced === u.state.doc) return;
    const kind = c.client.capabilities ? c.client.syncKind : TextDocumentSyncKind.Full;
    if (kind === TextDocumentSyncKind.None) {
      this._synced = u.state.doc;
      return;
    }
    if (kind === TextDocumentSyncKind.Incremental && u.startState.doc === this._synced) {
      const changes = [];
      for (const tr of u.transactions) if (tr.docChanged) for (const ch of contentChanges(tr.startState.doc, tr.changes)) changes.push(ch);
      c.client.changeDocument(c.uri, changes);
      this._synced = u.state.doc;
    } else this.flush();
  }

  /** Sends the current document if the server is behind (before a request made between frames). */
  flush(): void {
    const c = this._config;
    const doc = this._view.state.doc;
    if (!c || this._synced === null || this._synced === doc) return;
    if (!c.client.capabilities || c.client.syncKind !== TextDocumentSyncKind.None) c.client.changeDocument(c.uri, [{ text: doc.toString() }]);
    this._synced = doc;
  }

  destroy(): void {
    this._close();
  }

  private _open(config: LanguageServerConfig | null): void {
    this._config = config;
    if (!config || config.client.closed) return;
    const doc = this._view.state.doc;
    config.client.openDocument(config.uri, config.languageId, doc.toString());
    this._synced = doc;
  }

  private _close(): void {
    if (this._config && this._synced !== null) this._config.client.closeDocument(this._config.uri);
    this._synced = null;
    this._config = null;
  }
}

const documentSync = ViewPlugin.define((view) => new DocumentSync(view));

/** @cold Brings the server up to date with the view's document; call before a request of your own. */
export function syncDocument(view: EditorView): void {
  view.plugin(documentSync)?.flush();
}

// --- Diagnostics ---------------------------------------------------------------------------------

/** A diagnostic with its range as document offsets, mapped through edits since it arrived. */
export interface DocumentDiagnostic {
  readonly from: number;
  readonly to: number;
  readonly severity: SeverityName;
  readonly message: string;
  readonly source?: string;
  readonly code?: number | string;
  readonly diagnostic: Diagnostic;
}

class DiagnosticsState {
  items: DocumentDiagnostic[] = [];
  private _off: (() => void) | null = null;
  private _config: LanguageServerConfig | null = null;

  constructor(private readonly _view: EditorView) {
    this._subscribe(_view.state.facet(languageServerConfig));
  }

  update(u: ViewUpdate): void {
    const config = u.state.facet(languageServerConfig);
    if (config !== this._config) {
      this._subscribe(config);
      return;
    }
    if (!u.docChanged || this.items.length === 0) return;
    let items = this.items;
    for (const tr of u.transactions) {
      if (!tr.docChanged) continue;
      const ch = tr.changes;
      items = items.map((d) => {
        const from = ch.mapPos(d.from, 1);
        const to = Math.max(from, ch.mapPos(d.to, -1));
        return from === d.from && to === d.to ? d : { ...d, from, to };
      });
    }
    this.items = items;
  }

  destroy(): void {
    this._off?.();
  }

  private _subscribe(config: LanguageServerConfig | null): void {
    this._off?.();
    this._off = null;
    this._config = config;
    this.items = [];
    if (!config) return;
    this._off = config.client.onDiagnostics(config.uri, (p) => this._set(p));
    const current = config.client.diagnostics(config.uri);
    if (current) this._set(current);
  }

  private _set(p: PublishDiagnosticsParams): void {
    const c = this._config;
    // Diagnostics for an older version are replaced by the ones for the current text soon.
    if (!c || (p.version !== undefined && p.version !== null && p.version < c.client.documentVersion(c.uri))) return;
    const doc = this._view.state.doc;
    const items: DocumentDiagnostic[] = [];
    for (const d of p.diagnostics) {
      const { from, to } = fromRange(doc, d.range);
      items.push({ from, to, severity: SEVERITY_NAMES[d.severity ?? DiagnosticSeverity.Error] ?? 'error', message: d.message, ...(d.source !== undefined ? { source: d.source } : {}), ...(d.code !== undefined ? { code: d.code } : {}), diagnostic: d });
    }
    items.sort((a, b) => a.from - b.from || a.to - b.to);
    this.items = items;
    this._view.requestLayers();
  }
}

const diagnosticsState = ViewPlugin.define((view) => new DiagnosticsState(view));

/** The view's current diagnostics, sorted by position. */
export function diagnosticsOf(view: EditorView): readonly DocumentDiagnostic[] {
  return view.plugin(diagnosticsState)?.items ?? [];
}

/** @cold Squiggles under each diagnostic's range, by severity; drawn over the text. */
function diagnosticSquiggles(colors: Record<SeverityName, number>): Extension {
  return renderLayer.of({
    build(view: EditorView, sink: LayerSink, first: number, last: number): void {
      const items = view.plugin(diagnosticsState)?.items;
      if (!items || items.length === 0) return;
      const doc = view.state.doc;
      const tab = view.state.tabSize;
      const m = view.metrics;
      const t = Math.max(1, Math.round(m.dpr)) | 0;
      const w = m.cellW | 0;
      const half = Math.max(1, w >> 1);
      const y = (m.lineH - 2 * t) | 0;
      const from = doc.lineStart(first);
      const to = doc.lineEnd(last);
      for (const d of items) {
        if (d.to < from) continue;
        if (d.from > to) break;
        const color = colors[d.severity];
        if ((color & 0xff) === 0) continue;
        const la = Math.max(first, doc.lineNumberAt(d.from));
        const lb = Math.min(last, doc.lineNumberAt(d.to));
        for (let line = la; line <= lb; line++) {
          const start = doc.lineStart(line);
          const end = doc.lineEnd(line);
          const a = Math.max(d.from, start);
          const b = Math.min(d.to, end);
          const c0 = a > start ? cellColumnAt(doc, start, a, tab) : 0;
          let c1 = b < end ? cellColumnAt(doc, start, b, tab) : lineColumns(doc, start, end, tab);
          // An empty range (a missing semicolon, the end of the file) still gets one cell.
          if (c1 <= c0) c1 = c0 + 1;
          for (let c = c0; c < c1; c++) {
            sink.box(line, c, 0, y, half, t, color);
            sink.box(line, c, half, y + t, w - half, t, color);
          }
        }
      }
    },
  });
}

// --- Hover ---------------------------------------------------------------------------------------

function markedToNodes(m: MarkedString | Hover['contents'], out: Node[]): void {
  if (Array.isArray(m)) {
    for (const x of m as readonly MarkedString[]) markedToNodes(x, out);
    return;
  }
  if (typeof m === 'string') out.push(...markdownNodes(m));
  else if ('kind' in (m as object)) {
    const c = m as { kind: string; value: string };
    if (c.kind === 'markdown') out.push(...markdownNodes(c.value));
    else out.push(paragraph(c.value));
  } else out.push(codeBlock((m as { value: string }).value));
}

function paragraph(text: string): HTMLElement {
  const p = document.createElement('div');
  p.style.margin = '2px 0';
  // Inline code spans become <code>; other markdown punctuation is left as typed.
  const parts = text.split(/(`[^`\n]+`)/);
  for (const part of parts) {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      const code = document.createElement('code');
      code.style.fontFamily = 'ui-monospace, Menlo, Consolas, monospace';
      code.textContent = part.slice(1, -1);
      p.append(code);
    } else p.append(part.replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1'));
  }
  return p;
}

function codeBlock(text: string): HTMLElement {
  const pre = document.createElement('pre');
  pre.style.cssText = 'margin:2px 0;font-family:ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap';
  pre.textContent = text;
  return pre;
}

/** @cold A small markdown subset: fenced code blocks, paragraphs, inline code and rules. */
export function markdownNodes(md: string): Node[] {
  const out: Node[] = [];
  const fence = /```[^\n]*\n([\s\S]*?)```/g;
  let last = 0;
  const text = (s: string): void => {
    for (const block of s.split(/\n{2,}/)) {
      const t = block.trim();
      if (!t) continue;
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
        const hr = document.createElement('hr');
        hr.style.cssText = 'border:0;border-top:1px solid var(--gp-gutter);margin:4px 0';
        out.push(hr);
      } else out.push(paragraph(t));
    }
  };
  for (let m = fence.exec(md); m; m = fence.exec(md)) {
    text(md.slice(last, m.index));
    out.push(codeBlock(m[1]!.replace(/\n$/, '')));
    last = m.index + m[0].length;
  }
  text(md.slice(last));
  return out;
}

function hoverSource(colors: Record<SeverityName, string>, render?: (hover: Hover, view: EditorView) => Node | null) {
  return async (view: EditorView, pos: number): Promise<Tooltip | null> => {
    const c = view.state.facet(languageServerConfig);
    if (!c) return null;
    const nodes: Node[] = [];
    let anchor = pos;
    for (const d of diagnosticsOf(view)) {
      if (d.from > pos) break;
      if (d.to < pos) continue;
      const line = document.createElement('div');
      line.style.cssText = `margin:2px 0;border-left:3px solid ${colors[d.severity]};padding-left:6px`;
      line.textContent = d.message + (d.source ? `  ${d.source}${d.code !== undefined ? `(${d.code})` : ''}` : '');
      nodes.push(line);
      anchor = Math.min(anchor, d.from);
    }
    if (c.client.has('hoverProvider')) {
      syncDocument(view);
      const doc = view.state.doc;
      try {
        const hover = await c.client.request<Hover | null>('textDocument/hover', { textDocument: { uri: c.uri }, position: toPosition(doc, pos) });
        if (hover && view.state.doc === doc) {
          const custom = render ? render(hover, view) : undefined;
          if (custom) nodes.push(custom);
          else if (custom === undefined) markedToNodes(hover.contents, nodes);
          if (hover.range) anchor = fromRange(doc, hover.range).from;
        }
      } catch {
        // No hover (cancelled, content modified, server error): show the diagnostics alone.
      }
    }
    if (nodes.length === 0) return null;
    return {
      pos: anchor,
      above: true,
      create: () => {
        const box = tooltipBox('');
        box.style.whiteSpace = 'normal';
        // The tooltip layer has no width, so the box sizes to its content (up to tooltipBox's max-width).
        box.style.width = 'max-content';
        box.style.maxHeight = '40vh';
        box.style.overflow = 'auto';
        box.append(...nodes);
        return { dom: box };
      },
    };
  };
}

// --- Go to definition ----------------------------------------------------------------------------

type DefinitionResult = Location | readonly Location[] | readonly LocationLink[] | null;

function firstLocation(r: DefinitionResult): Location | null {
  const first = Array.isArray(r) ? (r as readonly (Location | LocationLink)[])[0] : (r as Location | null);
  if (!first) return null;
  if ('targetUri' in first) return { uri: first.targetUri, range: first.targetSelectionRange ?? first.targetRange };
  return first;
}

/** @cold Asks the server where the symbol at `pos` is defined; null when it isn't known. */
export async function findDefinition(view: EditorView, pos: number, signal?: AbortSignal): Promise<Location | null> {
  const c = view.state.facet(languageServerConfig);
  if (!c || c.client.closed) return null;
  await c.client.ready;
  if (!c.client.has('definitionProvider')) return null;
  syncDocument(view);
  const r = await c.client.request<DefinitionResult>('textDocument/definition', { textDocument: { uri: c.uri }, position: toPosition(view.state.doc, pos) }, signal);
  return firstLocation(r);
}

/** @cold Moves the cursor to the start of `range` and scrolls it to the middle of the view. */
export function revealRange(view: EditorView, range: Range): void {
  const { from } = fromRange(view.state.doc, range);
  view.dispatch({ selection: { anchor: from }, userEvent: 'select' });
  view.scrollIntoView(from, { y: 'center' });
  view.focus();
}

/**
 * @cold Jumps to the definition of the symbol at `pos` (default: the main cursor): within the
 * document, or through `openLocation` for another one. Resolves to whether a definition was found.
 */
export async function goToDefinition(view: EditorView, pos?: number): Promise<boolean> {
  const c = view.state.facet(languageServerConfig);
  if (!c) return false;
  const sel = view.state.selection;
  const at = pos ?? sel.head(sel.main);
  let loc: Location | null;
  try {
    loc = await findDefinition(view, at);
  } catch {
    return false;
  }
  if (!loc) return false;
  if (loc.uri === c.uri) revealRange(view, loc.range);
  else c.openLocation?.(loc, view);
  return true;
}

function isView(t: CommandTarget): t is EditorView {
  return typeof (t as Partial<EditorView>).posAtCoords === 'function';
}

const definitionCommand: CommandInfo = {
  id: GO_TO_DEFINITION,
  title: 'Go to Definition',
  category: 'navigation',
  run: (target) => {
    if (!isView(target) || !target.state.facet(languageServerConfig)) return false;
    void goToDefinition(target);
    return true;
  },
  isEnabled: (state) => state.facet(languageServerConfig) !== null,
};

const WORD = /[\p{L}\p{N}_$]/u;

/** @cold The identifier around `pos`, scanning at most 256 characters each way. */
function wordAt(doc: TextBuffer, pos: number): { from: number; to: number } | null {
  const line = doc.lineNumberAt(pos);
  const start = Math.max(doc.lineStart(line), pos - 256);
  const end = Math.min(doc.lineEnd(line), pos + 256);
  const text = doc.sliceString(start, end);
  let a = pos - start;
  let b = a;
  while (a > 0 && WORD.test(text[a - 1]!)) a--;
  while (b < text.length && WORD.test(text[b]!)) b++;
  return a === b ? null : { from: start + a, to: start + b };
}

const LINK_STYLE = Decoration.mark({ underline: 'solid' });
let isMac: boolean | null = null;

function modHeld(e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, mod: 'mod' | 'alt'): boolean {
  if (e.shiftKey) return false;
  if (mod === 'alt') return e.altKey && !e.metaKey && !e.ctrlKey;
  isMac ??= detectPlatform() === 'mac';
  return (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
}

/** Text-area coordinates of a pointer event, or null over the gutter. */
function textCoords(view: EditorView, e: MouseEvent): { x: number; y: number; pos: number } | null {
  const r = view.dom.getBoundingClientRect();
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  if (x < 0 || y < 0 || x > r.width || y > r.height) return null;
  const pos = view.posAtCoords({ x, y });
  const doc = view.state.doc;
  const textLeft = view.coordsAtPos(doc.lineStart(doc.lineNumberAt(pos))).left + view.scrollLeft;
  if (x < textLeft) return null;
  return { x, y, pos };
}

/**
 * The modifier-click part of go-to-definition: while the modifier is held, the word under the
 * pointer is underlined when the server knows its definition; a click there jumps to it.
 */
class DefinitionLinks {
  link: RangeSet = Decoration.none;
  private _word: { from: number; to: number } | null = null;
  private _pointer: MouseEvent | null = null;
  private _abort: AbortController | null = null;
  private readonly _onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Meta' && e.key !== 'Control' && e.key !== 'Alt' && e.key !== 'Shift') return;
    const p = this._pointer;
    const held = { metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey };
    if (p && modHeld(held, this.mod)) this._hover(p);
    else this.clear();
  };
  private readonly _onBlur = (): void => this.clear();

  constructor(
    private readonly _view: EditorView,
    readonly mod: 'mod' | 'alt',
  ) {
    addEventListener('keydown', this._onKey);
    addEventListener('keyup', this._onKey);
    addEventListener('blur', this._onBlur);
  }

  update(u: ViewUpdate): void {
    if (u.docChanged) this.clear();
  }

  destroy(): void {
    this.clear();
    removeEventListener('keydown', this._onKey);
    removeEventListener('keyup', this._onKey);
    removeEventListener('blur', this._onBlur);
  }

  move(e: PointerEvent): void {
    if (e.pointerType === 'touch') return;
    this._pointer = e;
    if (modHeld(e, this.mod)) this._hover(e);
    else this.clear();
  }

  leave(): void {
    this._pointer = null;
    this.clear();
  }

  /** A modifier-click: true when it was taken (the core then ignores it). */
  down(e: PointerEvent): boolean {
    if (e.button !== 0 || e.pointerType === 'touch' || !modHeld(e, this.mod)) return false;
    const view = this._view;
    const at = textCoords(view, e);
    if (!at) return false;
    // A modifier-drag inside a selection is the core's drag-to-copy.
    const sel = view.state.selection;
    for (let i = 0; i < sel.count; i++) {
      const a = Math.min(sel.anchor(i), sel.head(i));
      const b = Math.max(sel.anchor(i), sel.head(i));
      if (a < b && at.pos >= a && at.pos <= b) return false;
    }
    view.focus();
    void goToDefinition(view, at.pos).then((found) => {
      // No definition: the click places the cursor, as a plain click would.
      if (!found) view.dispatch({ selection: { anchor: at.pos }, userEvent: 'select' });
    });
    this.clear();
    return true;
  }

  clear(): void {
    this._abort?.abort();
    this._abort = null;
    this._word = null;
    if (this.link === Decoration.none) return;
    this.link = Decoration.none;
    this._view.dom.style.cursor = '';
    this._view.requestFrame();
  }

  private _hover(e: MouseEvent): void {
    const view = this._view;
    const at = textCoords(view, e);
    const word = at ? wordAt(view.state.doc, at.pos) : null;
    if (!word || !at) {
      this.clear();
      return;
    }
    if (this._word && this._word.from === word.from && this._word.to === word.to) return;
    this.clear();
    this._word = word;
    const abort = (this._abort = new AbortController());
    const doc = view.state.doc;
    findDefinition(view, at.pos, abort.signal).then(
      (loc) => {
        if (abort.signal.aborted || this._word !== word || view.state.doc !== doc || !loc) return;
        this.link = Decoration.set([{ from: word.from, to: word.to, value: LINK_STYLE }]);
        view.dom.style.cursor = 'pointer';
        view.requestFrame();
      },
      () => undefined,
    );
  }
}

function definitionLinks(mod: 'mod' | 'alt'): Extension {
  return ViewPlugin.define((view) => new DefinitionLinks(view, mod), {
    decorations: (v) => v.link,
    eventHandlers: {
      pointermove(e) {
        this.move(e as PointerEvent);
      },
      pointerleave() {
        this.leave();
      },
      pointerdown(e) {
        return this.down(e as PointerEvent);
      },
    },
  });
}

// --- The extension -------------------------------------------------------------------------------

/**
 * @cold Connects a view's document to a language server: syncs the text, shows diagnostics and
 * hover information, and adds go-to-definition (`lsp.goToDefinition`, plus Cmd/Ctrl+click).
 * Several views (with different URIs) can share one client.
 */
export function languageServer(config: LanguageServerConfig): Extension {
  const ext: Extension[] = [languageServerConfig.of(config), documentSync, commands.of([definitionCommand])];
  const diag = config.diagnostics ?? true;
  const colors = { ...DEFAULT_COLORS, ...(typeof diag === 'object' ? diag.colors : undefined) };
  if (diag !== false) {
    const packed = { error: parseColor(colors.error), warning: parseColor(colors.warning), info: parseColor(colors.info), hint: parseColor(colors.hint) };
    ext.push(diagnosticsState, diagnosticSquiggles(packed));
  }
  const hover = config.hover ?? true;
  if (hover !== false) {
    const opts = typeof hover === 'object' ? hover : {};
    ext.push(hoverTooltip(hoverSource(colors, opts.render), opts.delay !== undefined ? { delay: opts.delay } : {}));
  }
  const click = config.definitionClick ?? 'mod';
  if (click !== false) ext.push(definitionLinks(click));
  return ext;
}
