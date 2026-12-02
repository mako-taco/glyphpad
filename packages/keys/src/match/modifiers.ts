// keys/src/match/** is a hot directory: mem/no-hot-alloc applies to every function here.

export const MOD_CTRL = 1;
export const MOD_SHIFT = 2;
export const MOD_ALT = 4;
export const MOD_META = 8;
/** AltGr (Windows reports it as Ctrl+Alt): text input unless a binding names `altgr`. */
export const MOD_ALTGR = 16;

/** Keystroke integer: `keyId | mods << 16`. Key ids are u16; physical (`[Code]`) ids have bit 15 set. */
export const MOD_SHIFT_BITS = 16;

export interface ModifierSource {
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  getModifierState?(key: string): boolean;
}

/** Packs the modifier state of a keyboard event into a bit set; AltGr replaces Ctrl+Alt. */
export function modifierBits(e: ModifierSource): number {
  const m = (e.ctrlKey ? MOD_CTRL : 0) | (e.shiftKey ? MOD_SHIFT : 0) | (e.altKey ? MOD_ALT : 0) | (e.metaKey ? MOD_META : 0);
  if ((m & (MOD_CTRL | MOD_ALT)) === (MOD_CTRL | MOD_ALT) && e.getModifierState !== undefined && e.getModifierState('AltGraph')) {
    return (m & ~(MOD_CTRL | MOD_ALT)) | MOD_ALTGR;
  }
  return m;
}
