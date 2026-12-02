import type { KeyEventLike } from '../src/index.js';

export interface FakeKey extends KeyEventLike {
  prevented: boolean;
  stopped: boolean;
  repeat: boolean;
  isComposing: boolean;
  keyCode: number;
  timeStamp: number;
}

const PUNCT: Record<string, [string, string]> = {
  '`': ['Backquote', '~'], '-': ['Minus', '_'], '=': ['Equal', '+'], '[': ['BracketLeft', '{'], ']': ['BracketRight', '}'],
  '\\': ['Backslash', '|'], ';': ['Semicolon', ':'], "'": ['Quote', '"'], ',': ['Comma', '<'], '.': ['Period', '>'], '/': ['Slash', '?'],
};
const NAMED: Record<string, [string, string]> = {
  enter: ['Enter', 'Enter'], escape: ['Escape', 'Escape'], tab: ['Tab', 'Tab'], backspace: ['Backspace', 'Backspace'], delete: ['Delete', 'Delete'],
  up: ['ArrowUp', 'ArrowUp'], down: ['ArrowDown', 'ArrowDown'], left: ['ArrowLeft', 'ArrowLeft'], right: ['ArrowRight', 'ArrowRight'],
  home: ['Home', 'Home'], end: ['End', 'End'], pageup: ['PageUp', 'PageUp'], pagedown: ['PageDown', 'PageDown'], space: ['Space', ' '],
  f1: ['F1', 'F1'], shift: ['ShiftLeft', 'Shift'], ctrl: ['ControlLeft', 'Control'], alt: ['AltLeft', 'Alt'], meta: ['MetaLeft', 'Meta'],
};

let clock = 0;

/** A raw synthetic event. */
export function raw(key: string, code: string, mods = '', extra: Partial<FakeKey> = {}): FakeKey {
  const altgr = mods.includes('altgr');
  return {
    key, code,
    ctrlKey: mods.includes('ctrl') || altgr, shiftKey: mods.includes('shift'), altKey: /(^|\+)alt(\+|$)/.test(mods) || altgr, metaKey: mods.includes('meta'),
    getModifierState: (k: string) => k === 'AltGraph' && altgr,
    repeat: false, isComposing: false, keyCode: 0, timeStamp: (clock += 10),
    prevented: false, stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
    ...extra,
  };
}

/** A US-layout event for one chord written in binding syntax (`ctrl+shift+k`, `alt+up`). */
export function us(chord: string, extra: Partial<FakeKey> = {}): FakeKey {
  const parts = chord.split('+');
  const k = parts.pop()!;
  const mods = parts.join('+');
  const shift = parts.includes('shift');
  if (NAMED[k]) return raw(NAMED[k][1], NAMED[k][0], mods, extra);
  if (PUNCT[k]) return raw(shift ? PUNCT[k][1] : k, PUNCT[k][0], mods, extra);
  if (/^[0-9]$/.test(k)) return raw(shift ? ')!@#$%^&*('[Number(k)]! : k, `Digit${k}`, mods, extra);
  return raw(shift ? k.toUpperCase() : k, `Key${k.toUpperCase()}`, mods, extra);
}
