import { MOD_ALT, MOD_ALTGR, MOD_CTRL, MOD_META, MOD_SHIFT, MOD_SHIFT_BITS } from './match/modifiers.js';

// Key-id tables, built once at load. Ids index `KEY_NAMES`; 0 is "no key".

export type Platform = 'mac' | 'win' | 'linux';

const NAMED = 'enter escape tab backspace delete insert home end pageup pagedown up down left right space contextmenu shift ctrl alt meta';
const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;\',./';
/** US shifted characters, in `CHARS` order from '0' on, mapped back to their unshifted key. */
const SHIFTED = ')!@#$%^&*(~_+{}|:"<>?';

export const KEY_NAMES: string[] = [''];
export const FIRST_CHAR = NAMED.split(' ').length + 1 + 24;
/** Binding-syntax names (lowercase) to ids. */
export const byName = new Map<string, number>();
/** `KeyboardEvent.key` to ids, including both cases and US shifted symbols. */
export const byEventKey = new Map<string, number>();
/** `KeyboardEvent.code` to the US-layout key it carries. */
export const byCode = new Map<string, number>();
/** Physical key ids for `[Code]` bindings, interned at parse time. */
export const physIds = new Map<string, number>();
export const PHYS_NAMES: string[] = [''];
export const PHYSICAL = 0x8000;

const DOM_NAMES = 'Enter Escape Tab Backspace Delete Insert Home End PageUp PageDown ArrowUp ArrowDown ArrowLeft ArrowRight Space ContextMenu Shift Control Alt Meta'.split(' ');
const CODE_PUNCT = 'Backquote Minus Equal BracketLeft BracketRight Backslash Semicolon Quote Comma Period Slash'.split(' ');

function add(name: string): number {
  const id = KEY_NAMES.length;
  KEY_NAMES.push(name);
  byName.set(name, id);
  return id;
}

for (const [i, name] of NAMED.split(' ').entries()) {
  const id = add(name);
  const dom = DOM_NAMES[i]!;
  byEventKey.set(dom === 'Space' ? ' ' : dom, id);
  byCode.set(dom, id);
}
for (let f = 1; f <= 24; f++) {
  const id = add(`f${f}`);
  byEventKey.set(`F${f}`, id);
  byCode.set(`F${f}`, id);
}
for (const [i, ch] of [...CHARS].entries()) {
  const id = add(ch);
  byEventKey.set(ch, id);
  byEventKey.set(ch.toUpperCase(), id);
  if (i < 26) byCode.set(`Key${ch.toUpperCase()}`, id);
  else if (i < 36) {
    byCode.set(`Digit${ch}`, id);
    byCode.set(`Numpad${ch}`, id);
  } else byCode.set(CODE_PUNCT[i - 36]!, id);
  if (i >= 26 && SHIFTED[i - 26]) byEventKey.set(SHIFTED[i - 26]!, id);
}
for (const [alias, name] of [
  ['esc', 'escape'], ['return', 'enter'], ['arrowup', 'up'], ['arrowdown', 'down'], ['arrowleft', 'left'], ['arrowright', 'right'],
  ['del', 'delete'], ['ins', 'insert'], ['control', 'ctrl'], ['plus', '='],
] as const) byName.set(alias, byName.get(name)!);
byEventKey.set('Esc', byName.get('escape')!);
byCode.set('NumpadEnter', byName.get('enter')!);
for (const side of ['Left', 'Right']) {
  byCode.set(`Shift${side}`, byName.get('shift')!);
  byCode.set(`Control${side}`, byName.get('ctrl')!);
  byCode.set(`Alt${side}`, byName.get('alt')!);
  byCode.set(`Meta${side}`, byName.get('meta')!);
}

export const KEY_ESCAPE = byName.get('escape')!;
export const KEY_SPACE = byName.get('space')!;
const KEY_SHIFT = byName.get('shift')!;

/** The modifier bit a modifier key carries itself, or 0 for other keys. */
export function ownModifier(id: number): number {
  const d = id - KEY_SHIFT;
  return d === 0 ? MOD_SHIFT : d === 1 ? MOD_CTRL : d === 2 ? MOD_ALT : d === 3 ? MOD_META : 0;
}

const MODIFIER_WORDS: Record<string, number> = {
  ctrl: MOD_CTRL, control: MOD_CTRL, shift: MOD_SHIFT, alt: MOD_ALT, option: MOD_ALT, opt: MOD_ALT,
  meta: MOD_META, cmd: MOD_META, command: MOD_META, win: MOD_META, super: MOD_META, altgr: MOD_ALTGR,
};

/** Physical id for a `KeyboardEvent.code`, interned. Cold. */
export function physicalId(code: string): number {
  let id = physIds.get(code);
  if (id === undefined) {
    id = PHYSICAL | PHYS_NAMES.length;
    PHYS_NAMES.push(code);
    physIds.set(code, id);
  }
  return id;
}

/** Parses one chord (`mod+shift+k`, `[KeyZ]`, `shift`) into a keystroke integer, or -1. Cold. */
export function parseChord(chord: string, platform: Platform): number {
  const parts = chord.split('+');
  let mods = 0;
  let key = 0;
  for (let i = 0; i < parts.length; i++) {
    let p = parts[i]!.toLowerCase();
    if (p === '' && i === parts.length - 1 && i > 0) p = '=';
    else if (p === '') continue;
    const m = p === 'mod' ? (platform === 'mac' ? MOD_META : MOD_CTRL) : MODIFIER_WORDS[p];
    const last = i === parts.length - 1;
    if (m !== undefined && !last) {
      mods |= m;
      continue;
    }
    if (!last || key) return -1;
    const raw = parts[i]!;
    if (raw.length > 2 && raw.startsWith('[') && raw.endsWith(']')) key = physicalId(raw.slice(1, -1));
    else key = byName.get(p) ?? byEventKey.get(raw) ?? 0;
    if (!key) return -1;
  }
  if (!key) return -1;
  return key | ((mods & ~ownModifier(key)) << MOD_SHIFT_BITS);
}

/** Parses a space-separated sequence of chords. Null when any chord is invalid. Cold. */
export function parseSequence(key: string, platform: Platform): number[] | null {
  const out: number[] = [];
  for (const chord of key.trim().split(/\s+/)) {
    const ks = parseChord(chord, platform);
    if (ks < 0) return null;
    out.push(ks);
  }
  return out.length > 0 ? out : null;
}

/** Canonical binding-syntax string for a keystroke (`ctrl+shift+k`, `cmd+d` on macOS). Cold. */
export function chordString(ks: number, platform: Platform): string {
  const m = ks >>> MOD_SHIFT_BITS;
  const id = ks & 0xffff;
  let s = '';
  if (m & MOD_CTRL) s += 'ctrl+';
  if (m & MOD_SHIFT) s += 'shift+';
  if (m & MOD_ALT) s += 'alt+';
  if (m & MOD_ALTGR) s += 'altgr+';
  if (m & MOD_META) s += platform === 'mac' ? 'cmd+' : 'meta+';
  return s + (id & PHYSICAL ? `[${PHYS_NAMES[id & 0x7fff]}]` : KEY_NAMES[id]);
}

export function sequenceString(seq: readonly number[], platform: Platform): string {
  return seq.map((ks) => chordString(ks, platform)).join(' ');
}

/** The running platform, from `navigator.userAgentData.platform` with a `navigator.platform` fallback. */
export function detectPlatform(): Platform {
  const nav = (globalThis as { navigator?: { platform?: string; userAgentData?: { platform?: string } } }).navigator;
  const p = (nav?.userAgentData?.platform ?? nav?.platform ?? '').toLowerCase();
  return p.startsWith('mac') || p.includes('iphone') || p.includes('ipad') ? 'mac' : p.startsWith('win') ? 'win' : 'linux';
}
