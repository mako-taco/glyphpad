import { Facet } from '../state/extension.js';
import type { EditorState, Transaction } from '../state/transaction.js';

// Commands (plan §8.3, §10). A StateCommand needs only a state and a dispatch function, so it
// runs headless; view commands (M2+) wrap it. Returning false means "didn't apply", so keymaps
// fall through to the next binding.

export interface CommandTarget {
  readonly state: EditorState;
  readonly dispatch: (tr: Transaction) => void;
}

export type StateCommand<Args = undefined> = (target: CommandTarget, args?: Readonly<Args>) => boolean;

export type CommandCategory = 'selection' | 'cursor' | 'edit' | 'history';

/** A command of any argument type, as registries hold them (ids are strings, so args are untyped). */
// oxlint-disable-next-line typescript/no-explicit-any -- see above
export type AnyStateCommand = (target: CommandTarget, args?: any) => boolean;

export interface CommandInfo {
  /** Stable id, `editor.*` for built-ins. */
  readonly id: string;
  readonly title: string;
  readonly category: CommandCategory | (string & {});
  readonly run: AnyStateCommand;
  /** Whether the command can apply in this state (menus, palettes, `when` clauses). Default: true. */
  readonly isEnabled?: (state: EditorState) => boolean;
}

/**
 * Registers commands: `commands.of([info, …])`. Higher-precedence registrations win for an id;
 * built-ins are the fallback (see `getCommand`).
 */
export const commands = Facet.define<readonly CommandInfo[], ReadonlyMap<string, CommandInfo>>({
  combine: (lists) => {
    const map = new Map<string, CommandInfo>();
    for (const list of lists) for (const info of list) if (!map.has(info.id)) map.set(info.id, info);
    return map;
  },
  name: 'commands',
});
