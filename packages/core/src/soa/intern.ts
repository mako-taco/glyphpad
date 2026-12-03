// Interning tables (plan §3.2): strings are mapped to dense integer ids at cold time, so hot code
// only handles numbers (MEM-1).

export class Interner {
  private readonly _ids = new Map<string, number>();
  private readonly _names: string[] = [];

  /** Cold: id for `name`, assigned on first sight. */
  intern(name: string): number {
    let id = this._ids.get(name);
    if (id === undefined) {
      id = this._names.length;
      this._names.push(name);
      this._ids.set(name, id);
    }
    return id;
  }

  /** Id for `name`, or -1 when it was never interned. */
  lookup(name: string): number {
    return this._ids.get(name) ?? -1;
  }

  name(id: number): string | undefined {
    return this._names[id];
  }

  get size(): number {
    return this._names.length;
  }
}

export const STYLE_BOLD = 1;
export const STYLE_ITALIC = 2;
export const STYLE_UNDERLINE = 4;
export const STYLE_SQUIGGLE = 8;
export const STYLE_STRIKE = 16;
/** A line decoration: the background covers whole lines (§8.4). */
export const STYLE_LINE = 32;

export interface StyleSpec {
  /** CSS hex color: #rgb, #rgba, #rrggbb or #rrggbbaa. */
  readonly color?: string;
  readonly background?: string;
  readonly fontWeight?: 'normal' | 'bold';
  readonly fontStyle?: 'normal' | 'italic';
  readonly underline?: 'none' | 'solid' | 'squiggle';
  readonly strikethrough?: boolean;
  /** Line decoration: the background spans every line the range touches. */
  readonly wholeLine?: boolean;
}

/**
 * Struct-of-arrays style table indexed by styleId: fg and bg as packed RGBA (0 = unset), flags as
 * bits. Style 0 is the default (all unset). Equal specs share an id.
 */
export class StyleTable {
  fg = new Uint32Array(64);
  bg = new Uint32Array(64);
  flags = new Uint8Array(64);
  private _count = 1;
  private readonly _keys = new Map<string, number>([['0|0|0', 0]]);

  get size(): number {
    return this._count;
  }

  /** Cold: interns a style and returns its styleId. */
  intern(spec: StyleSpec): number {
    const fg = spec.color ? parseColor(spec.color) : 0;
    const bg = spec.background ? parseColor(spec.background) : 0;
    let flags = 0;
    if (spec.fontWeight === 'bold') flags |= STYLE_BOLD;
    if (spec.fontStyle === 'italic') flags |= STYLE_ITALIC;
    if (spec.underline === 'solid') flags |= STYLE_UNDERLINE;
    if (spec.underline === 'squiggle') flags |= STYLE_SQUIGGLE;
    if (spec.strikethrough) flags |= STYLE_STRIKE;
    if (spec.wholeLine) flags |= STYLE_LINE;
    const key = `${fg}|${bg}|${flags}`;
    const existing = this._keys.get(key);
    if (existing !== undefined) return existing;
    if (this._count >= 0xffff) throw new RangeError('style table full (65535 styles)');
    const id = this._count++;
    if (id >= this.fg.length) this._grow();
    this.fg[id] = fg;
    this.bg[id] = bg;
    this.flags[id] = flags;
    this._keys.set(key, id);
    return id;
  }

  private _grow(): void {
    const cap = this.fg.length * 2;
    const fg = new Uint32Array(cap);
    fg.set(this.fg);
    this.fg = fg;
    const bg = new Uint32Array(cap);
    bg.set(this.bg);
    this.bg = bg;
    const flags = new Uint8Array(cap);
    flags.set(this.flags);
    this.flags = flags;
  }
}

/**
 * Scope ids to style ids. A theme is one Uint32Array from scopeId to styleId, so switching themes
 * rebuilds a single table.
 */
export class ScopeTable {
  readonly scopes = new Interner();
  private _theme = new Uint32Array(64);

  /** Cold. */
  intern(scope: string): number {
    const id = this.scopes.intern(scope);
    if (id >= this._theme.length) {
      const next = new Uint32Array(Math.max(id + 1, this._theme.length * 2));
      next.set(this._theme);
      this._theme = next;
    }
    return id;
  }

  /** Cold: sets the style for a scope. */
  setStyle(scope: string, styleId: number): void {
    this._theme[this.intern(scope)] = styleId;
  }

  /** @hot */
  styleOf(scopeId: number): number {
    return this._theme[scopeId] ?? 0;
  }
}

/** Parses #rgb, #rgba, #rrggbb or #rrggbbaa into packed 0xRRGGBBAA. */
export function parseColor(css: string): number {
  const m = /^#([0-9a-f]{3,8})$/i.exec(css.trim());
  if (!m) throw new Error(`unsupported color ${css} (use #rgb, #rgba, #rrggbb or #rrggbbaa)`);
  let hex = m[1]!;
  if (hex.length === 3 || hex.length === 4) hex = hex.replace(/./g, '$&$&');
  if (hex.length === 6) hex += 'ff';
  if (hex.length !== 8) throw new Error(`unsupported color ${css}`);
  return parseInt(hex, 16) >>> 0;
}
