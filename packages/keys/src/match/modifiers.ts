// keys/src/match/** is a hot directory: mem/no-hot-alloc applies to every function here.

export const MOD_CTRL = 1;
export const MOD_SHIFT = 2;
export const MOD_ALT = 4;
export const MOD_META = 8;

interface ModifierSource {
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

/** Packs the modifier state of a keyboard event into a bit set. */
export function modifierBits(e: ModifierSource): number {
  return (e.ctrlKey ? MOD_CTRL : 0) | (e.shiftKey ? MOD_SHIFT : 0) | (e.altKey ? MOD_ALT : 0) | (e.metaKey ? MOD_META : 0);
}
