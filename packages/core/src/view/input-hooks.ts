import { Facet } from '../state/extension.js';
import type { EditorView } from './editor-view.js';

// Low-level input hooks and the native-intent baseline (plan §8.3, §13). The core binds no keys:
// hooks see raw events first, and the only editing the core does on its own is mapping the
// platform's editing intents (`beforeinput`) to commands, which `inputIntents` can change.

export const MOD_CTRL = 1;
export const MOD_ALT = 2;
export const MOD_SHIFT = 4;
export const MOD_META = 8;

const codeIds = new Map<string, number>();
const codeNames: string[] = [''];
const keyIds = new Map<string, number>();
const keyNames: string[] = [''];

/** @cold Interns a `KeyboardEvent.code` value; ids start at 1 and are stable for the page's lifetime. */
function internCode(code: string): number {
  const id = codeNames.length;
  codeIds.set(code, id);
  codeNames.push(code);
  return id;
}

/** @cold */
function internKey(key: string): number {
  const id = keyNames.length;
  keyIds.set(key, id);
  keyNames.push(key);
  return id;
}

/** The id of a `KeyboardEvent.code` value (`'KeyZ'`), as used in keystroke integers. */
export function codeId(code: string): number {
  return codeIds.get(code) ?? internCode(code);
}

/** The id of a `KeyboardEvent.key` value (`'z'`, `'Enter'`). */
export function keyId(key: string): number {
  return keyIds.get(key) ?? internKey(key);
}

export function codeName(id: number): string {
  return codeNames[id] ?? '';
}

export function keyName(id: number): string {
  return keyNames[id] ?? '';
}

/** Keystroke integer: the physical key's code id and the modifier bits, `(codeId << 4) | mods`. */
export function keystroke(code: number, mods: number): number {
  return (code << 4) | mods;
}

export function eventMods(e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): number {
  return (e.ctrlKey ? MOD_CTRL : 0) | (e.altKey ? MOD_ALT : 0) | (e.shiftKey ? MOD_SHIFT : 0) | (e.metaKey ? MOD_META : 0);
}

/** Borrowed per-event key data (MEM-3): valid only during the hook call, then reused. */
export interface KeyInfo {
  /** `(codeId << 4) | mods`; see `keystroke`. */
  readonly keystroke: number;
  /** `KeyboardEvent.code` id; `codeName(id)` gives the string. */
  readonly code: number;
  /** `KeyboardEvent.key` id; `keyName(id)` gives the string. */
  readonly key: number;
  /** `MOD_*` bits. */
  readonly mods: number;
  readonly repeat: boolean;
  /** Part of an IME composition (`isComposing`, or keyCode 229). */
  readonly composing: boolean;
}

/** @internal The mutable instance behind the borrowed `KeyInfo`. */
export class KeyInfoScratch implements KeyInfo {
  keystroke = 0;
  code = 0;
  key = 0;
  mods = 0;
  repeat = false;
  composing = false;

  fill(e: KeyboardEvent): this {
    this.code = codeId(e.code);
    this.key = keyId(e.key);
    this.mods = eventMods(e);
    this.keystroke = keystroke(this.code, this.mods);
    this.repeat = e.repeat;
    this.composing = e.isComposing || e.keyCode === 229;
    return this;
  }
}

export const COMPOSITION_START = 0;
export const COMPOSITION_UPDATE = 1;
export const COMPOSITION_END = 2;

/** Borrowed composition data, reused between calls. */
export interface CompositionInfo {
  /** `COMPOSITION_START`, `COMPOSITION_UPDATE` or `COMPOSITION_END`. */
  readonly phase: number;
  /** The browser event's `data`: the composing text (the committed text at the end). */
  readonly data: string;
  /** Document range of the composing text after this phase (equal at the start). */
  readonly from: number;
  readonly to: number;
}

/** @internal */
export class CompositionScratch implements CompositionInfo {
  phase = 0;
  data = '';
  from = 0;
  to = 0;
}

/** Hooks are called in precedence order; returning `true` means handled (the event's default is prevented). */
export interface InputHooks {
  keydown?(event: KeyboardEvent, view: EditorView, info: Readonly<KeyInfo>): boolean;
  keyup?(event: KeyboardEvent, view: EditorView, info: Readonly<KeyInfo>): boolean;
  /** A native editing intent (`event.inputType`) before the core maps it to a command. */
  beforeinput?(event: InputEvent, intent: string, view: EditorView): boolean;
  /** Observes IME composition; it can't cancel it (the OS owns composition). */
  composition?(info: Readonly<CompositionInfo>, view: EditorView): void;
  focus?(event: FocusEvent, view: EditorView): void;
  blur?(event: FocusEvent, view: EditorView): void;
  /** Also receive key events that are part of an IME composition. Default false, which protects IME. */
  readonly duringComposition?: boolean;
}

export const inputHooks = Facet.define<InputHooks, readonly InputHooks[]>({ name: 'inputHooks' });

/**
 * The native-intent baseline (§8.3): `beforeinput` input types and the commands they run.
 * `insertReplacementText` (autocorrect, spell check) has no mapping: a textarea reports no target
 * range, so the browser applies it and the core reconciles the textarea's new value.
 */
export const defaultInputIntents: Readonly<Record<string, string>> = {
  insertText: 'editor.type',
  insertLineBreak: 'editor.insertNewline',
  insertParagraph: 'editor.insertNewline',
  deleteContentBackward: 'editor.deleteCharBackward',
  deleteContentForward: 'editor.deleteCharForward',
  deleteWordBackward: 'editor.deleteWordBackward',
  deleteWordForward: 'editor.deleteWordForward',
  deleteSoftLineBackward: 'editor.deleteToLineStart',
  deleteHardLineBackward: 'editor.deleteToLineStart',
  deleteSoftLineForward: 'editor.deleteToLineEnd',
  deleteHardLineForward: 'editor.deleteToLineEnd',
  historyUndo: 'editor.undo',
  historyRedo: 'editor.redo',
};

/**
 * Overrides intent mappings: `inputIntents.of({ historyUndo: 'my.undo', insertParagraph: null })`
 * remaps or disables (`null`) single intents; `inputIntents.of(null)` disables the baseline.
 * Higher precedence wins per intent. A disabled intent is still prevented, so the hidden textarea
 * never edits on its own.
 */
export const inputIntents = Facet.define<Readonly<Record<string, string | null>> | null, ReadonlyMap<string, string>>({
  combine: (values) => {
    const map = new Map<string, string>(Object.entries(defaultInputIntents));
    for (let i = values.length - 1; i >= 0; i--) {
      const v = values[i];
      if (v === null || v === undefined) {
        map.clear();
        continue;
      }
      for (const [intent, id] of Object.entries(v)) {
        if (id === null) map.delete(intent);
        else map.set(intent, id);
      }
    }
    return map;
  },
  name: 'inputIntents',
});

/**
 * Whether native caret movement in the hidden textarea (unbound arrows, screen readers, mobile
 * handles) moves the editor selection. Default true.
 */
export const nativeSelectionSync = Facet.define<boolean, boolean>({ combine: (v) => v[0] ?? true, name: 'nativeSelectionSync' });

/** `editor.cancel` handlers, run in precedence order before the default (drop cursors, collapse). */
export const cancelHandlers = Facet.define<(view: EditorView) => boolean, readonly ((view: EditorView) => boolean)[]>({ name: 'cancelHandlers' });
