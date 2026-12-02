import { describe, expect, it } from 'vitest';
import { MOD_ALT, MOD_CTRL, MOD_META, MOD_SHIFT, modifierBits } from '../src/index.js';

describe('modifierBits', () => {
  it('packs each modifier into its own bit', () => {
    const none = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    expect(modifierBits(none)).toBe(0);
    expect(modifierBits({ ...none, ctrlKey: true, metaKey: true })).toBe(MOD_CTRL | MOD_META);
    expect(modifierBits({ ...none, shiftKey: true, altKey: true })).toBe(MOD_SHIFT | MOD_ALT);
  });
});
