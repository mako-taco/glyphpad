import type { Binding, ResolvedBinding } from './keymap.js';
import { MOD_ALT, MOD_ALTGR, MOD_CTRL, MOD_META, MOD_SHIFT, MOD_SHIFT_BITS } from './match/modifiers.js';
import { byCode, detectPlatform, FIRST_CHAR, KEY_NAMES, parseSequence, PHYS_NAMES, PHYSICAL, type Platform } from './names.js';

const MAC: Record<string, string> = { up: '↑', down: '↓', left: '←', right: '→', enter: '↩', escape: '⎋', backspace: '⌫', delete: '⌦', tab: '⇥' };
const PC: Record<string, string> = { escape: 'Esc', pageup: 'PageUp', pagedown: 'PageDown', contextmenu: 'Menu' };

function keyLabel(id: number, platform: Platform): string {
  if (id & PHYSICAL) {
    const code = PHYS_NAMES[id & 0x7fff]!;
    const us = byCode.get(code);
    return us ? keyLabel(us, platform) : code;
  }
  const name = KEY_NAMES[id]!;
  if (id >= FIRST_CHAR) return name.toUpperCase();
  return (platform === 'mac' ? MAC[name] : undefined) ?? PC[name] ?? name[0]!.toUpperCase() + name.slice(1);
}

/** Display string for a keystroke integer: `⌘⇧K` on macOS, `Ctrl+Shift+K` elsewhere. */
export function formatKeystroke(ks: number, platform: Platform = detectPlatform()): string {
  const m = ks >>> MOD_SHIFT_BITS;
  const key = keyLabel(ks & 0xffff, platform);
  if (platform === 'mac') {
    return (m & MOD_CTRL ? '⌃' : '') + (m & (MOD_ALT | MOD_ALTGR) ? '⌥' : '') + (m & MOD_SHIFT ? '⇧' : '') + (m & MOD_META ? '⌘' : '') + key;
  }
  const parts: string[] = [];
  if (m & MOD_CTRL) parts.push('Ctrl');
  if (m & MOD_ALTGR) parts.push('AltGr');
  if (m & MOD_ALT) parts.push('Alt');
  if (m & MOD_SHIFT) parts.push('Shift');
  if (m & MOD_META) parts.push(platform === 'win' ? 'Win' : 'Super');
  parts.push(key);
  return parts.join('+');
}

/** Display string for a key string, binding or resolved binding; chords are space-separated. */
export function formatKey(key: string | Readonly<Binding> | ResolvedBinding, platform: Platform = detectPlatform()): string {
  let seq: readonly number[] | null;
  if (typeof key === 'string') seq = parseSequence(key, platform);
  else if ('sequence' in key) seq = key.sequence;
  else {
    const k = typeof key.key === 'string' ? key.key : (key.key[platform] ?? key.key.default);
    seq = k ? parseSequence(k, platform) : null;
  }
  if (!seq) return typeof key === 'string' ? key : '';
  return seq.map((ks) => formatKeystroke(ks, platform)).join(' ');
}
