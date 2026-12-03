import { describe, expect, it } from 'vitest';
import { GlyphAtlas, INFO_COLOR, INFO_INVISIBLE } from '../src/index.js';
import { GLYPH_BOLD, GLYPH_ITALIC } from '../src/render/atlas.js';

const font = { family: 'monospace', sizePx: 14, cellW: 8, lineH: 18, baseline: 13 };
const ONE_CELL = 1;

describe('glyph atlas styles (§6.1)', () => {
  it('keys glyphs by cluster and style', () => {
    const a = new GlyphAtlas('t', font);
    const styles = [0, GLYPH_BOLD, GLYPH_ITALIC, GLYPH_BOLD | GLYPH_ITALIC];
    for (const cp of [0x61, 0x3b1]) {
      const ids = styles.map((s) => a.glyphCp(cp, ONE_CELL, s));
      expect(new Set(ids).size).toBe(4);
      expect(styles.map((s) => a.glyphCp(cp, ONE_CELL, s))).toEqual(ids);
    }
    const units = new Uint16Array([0x65, 0x301]);
    const plain = a.glyphUnits(units, 0, 2, ONE_CELL);
    const bold = a.glyphUnits(units, 0, 2, ONE_CELL, GLYPH_BOLD);
    expect(bold).not.toBe(plain);
    expect(a.glyphUnits(units, 0, 2, ONE_CELL, GLYPH_BOLD)).toBe(bold);
    expect(a.glyphUnits(units, 0, 2, ONE_CELL)).toBe(plain);
  });

  it('keeps one glyph for placeholders and color emoji', () => {
    const a = new GlyphAtlas('t', font);
    expect(a.glyphCp(1, ONE_CELL | INFO_INVISIBLE, GLYPH_BOLD)).toBe(a.glyphCp(1, ONE_CELL | INFO_INVISIBLE));
    expect(a.glyphCp(0x1f600, 2 | INFO_COLOR, GLYPH_ITALIC)).toBe(a.glyphCp(0x1f600, 2 | INFO_COLOR));
  });
});
