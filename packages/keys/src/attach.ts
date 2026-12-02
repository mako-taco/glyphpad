import type { Keymap } from './keymap.js';
import { Dispatcher, type DispatchOptions } from './match/dispatcher.js';
import { eventKeystroke, type KeyEventLike } from './match/encode.js';
import type { ContextSource } from './match/vm.js';
import { chordString, ownModifier } from './names.js';

export interface AttachOptions extends DispatchOptions {
  /** Listen in the capture phase. Default false: inner scopes (bubbling) resolve first. */
  readonly capture?: boolean;
}

/**
 * Attaches a keymap to a DOM target as one scope. Keydowns bubble from the innermost scope
 * outward, and a match stops propagation, so inner scopes win.
 */
export function attach(keymap: Keymap, target: EventTarget, options: AttachOptions): () => void {
  const d = createDispatcher(keymap, options);
  const opts = { capture: options.capture === true };
  const down = (e: Event): void => void d.keydown(e as KeyboardEvent);
  const up = (e: Event): void => void d.keyup(e as KeyboardEvent);
  const reset = (): void => d.reset();
  target.addEventListener('keydown', down, opts);
  target.addEventListener('keyup', up, opts);
  target.addEventListener('focusout', reset, opts);
  return () => {
    target.removeEventListener('keydown', down, opts);
    target.removeEventListener('keyup', up, opts);
    target.removeEventListener('focusout', reset, opts);
    d.reset();
  };
}

/** A dispatcher without DOM listeners, for hosts that deliver key events themselves (the editor adapter). */
export function createDispatcher(keymap: Keymap, options: DispatchOptions): Dispatcher {
  if (__DEV__ && options.context) warnUndeclared(keymap, options.context);
  return new Dispatcher(keymap, options);
}

/** Resolves with the next non-modifier keystroke on `target`, as binding syntax (`ctrl+shift+k`). */
export function record(keymap: Keymap, target: EventTarget): Promise<string> {
  return new Promise((resolve) => {
    const on = (ev: Event): void => {
      const e = ev as KeyboardEvent & KeyEventLike;
      if (e.isComposing) return;
      const ks = eventKeystroke(e, keymap._codeMode);
      if (ks === 0 || ownModifier(ks & 0xffff) !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      target.removeEventListener('keydown', on, true);
      resolve(chordString(ks, keymap.platform));
    };
    target.addEventListener('keydown', on, true);
  });
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

type Declares = ContextSource & { has?(name: string): boolean; list?(): readonly { name: string }[]; keys?(): Iterable<string> };

function warnUndeclared(keymap: Keymap, context: Declares): void {
  if (!context.has) return;
  keymap._ensure();
  const declared = context.list ? context.list().map((k) => k.name) : context.keys ? [...context.keys()] : [];
  for (const name of keymap._when.names) {
    if (context.has(name)) continue;
    const near = declared.map((d) => [d, distance(name, d)] as const).sort((a, b) => a[1] - b[1])[0];
    console.warn(`@glyphpad/keys: when-clause key "${name}" isn't declared and reads as false${near && near[1] <= 3 ? `; did you mean "${near[0]}"?` : ''}`);
  }
}
