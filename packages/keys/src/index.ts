export const KEYS_VERSION = '0.0.0';

export { attach, createDispatcher, record, type AttachOptions } from './attach.js';
export { Context, createContext, type ContextListener } from './context.js';
export { formatKey, formatKeystroke } from './format.js';
export {
  createKeymap, Keymap, type Binding, type Conflict, type Explanation, type KeymapOptions, type KeySpec, type ResolvedBinding,
} from './keymap.js';
export { Dispatcher, type DispatchOptions, type MatchInfo, type PendingChord, type RunCommand } from './match/dispatcher.js';
export { eventKeystroke, type KeyEventLike } from './match/encode.js';
export { modifierBits, MOD_ALT, MOD_ALTGR, MOD_CTRL, MOD_META, MOD_SHIFT, type ModifierSource } from './match/modifiers.js';
export type { ContextSource } from './match/vm.js';
export { chordString, detectPlatform, parseSequence, sequenceString, type Platform } from './names.js';
export { compileWhen, WhenError } from './when.js';
