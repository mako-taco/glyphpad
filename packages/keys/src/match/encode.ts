// keys/src/match/** is a hot directory: mem/no-hot-alloc applies to every function here.
import { byCode, byEventKey, FIRST_CHAR, ownModifier, physIds } from '../names.js';
import { modifierBits, MOD_SHIFT_BITS, type ModifierSource } from './modifiers.js';

/** The parts of a `KeyboardEvent` the matcher reads (synthetic events work too). */
export interface KeyEventLike extends ModifierSource {
  readonly key: string;
  readonly code: string;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly timeStamp?: number;
  readonly target?: EventTarget | null;
  preventDefault?(): void;
  stopPropagation?(): void;
}

/**
 * The logical key: named keys by `event.key`; characters by `event.key` when the layout produces
 * a Latin character, else by the US-layout character of `event.code` (Cyrillic, dead keys, macOS
 * Option). In code mode every character comes from `event.code`.
 */
export function logicalKey(e: KeyEventLike, codeMode: boolean): number {
  const k = byEventKey.get(e.key);
  if (k !== undefined && (k < FIRST_CHAR || !codeMode)) return k;
  const c = byCode.get(e.code);
  return c !== undefined ? c : k !== undefined ? k : 0;
}

/** Logical keystroke (`key | mods << 16`); a modifier key doesn't carry its own bit. 0 when unknown. */
export function eventKeystroke(e: KeyEventLike, codeMode: boolean): number {
  const key = logicalKey(e, codeMode);
  if (key === 0) return 0;
  return key | ((modifierBits(e) & ~ownModifier(key)) << MOD_SHIFT_BITS);
}

/** Physical keystroke for `[Code]` bindings, or 0 when no binding names this code. */
export function physicalKeystroke(e: KeyEventLike): number {
  const id = physIds.get(e.code);
  return id === undefined ? 0 : id | (modifierBits(e) << MOD_SHIFT_BITS);
}
