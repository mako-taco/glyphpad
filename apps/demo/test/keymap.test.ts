import { describe, expect, it } from 'vitest';
import { builtinCommands, viewCommands } from '../../../packages/core/src/index.js';
import { syntaxCommandInfos } from '../../../packages/core/src/lang-lezer.js';
import { foldCommands } from '../../../packages/core/src/fold.js';
import { searchCommands } from '../../../packages/core/src/search.js';
import { createKeymap, type Platform } from '../../../packages/keys/src/index.js';
import { fuzzyScore } from '../src/keymap/palette.js';
import { demoCommandIds } from '../src/keymap/shell.js';
import { unboundCommands, vscodeKeymap } from '../src/keymap/vscode-keymap.js';

// Action audit (plan §10.1): every binding targets a public command, and every public command is
// bound on some platform or allow-listed with a reason.

const publicIds = new Set<string>([...builtinCommands.map((c) => c.id), ...viewCommands.map((c) => c.id), ...demoCommandIds, ...searchCommands.map((c) => c.id), ...foldCommands.map((c) => c.id), ...syntaxCommandInfos.map((c) => c.id), 'brackets.deleteBracketPair', 'lsp.goToDefinition']);
const platforms: Platform[] = ['mac', 'win', 'linux'];

describe('VS Code keymap audit', () => {
  it('binds only public commands', () => {
    const bad = vscodeKeymap.map((b) => b.command.replace(/^-/, '')).filter((id) => !publicIds.has(id));
    expect(bad).toEqual([]);
  });

  it('parses on every platform', () => {
    for (const platform of platforms) {
      const km = createKeymap({ bindings: vscodeKeymap, platform });
      const keyed = vscodeKeymap.filter((b) => typeof b.key === 'string' || b.key[platform] !== undefined || b.key.default !== undefined);
      expect(km.bindings().length, platform).toBe(keyed.length);
    }
  });

  it('covers every public command or gives a reason', () => {
    const bound = new Set(vscodeKeymap.map((b) => b.command));
    const missing = [...publicIds].filter((id) => !bound.has(id) && !unboundCommands[id]);
    expect(missing).toEqual([]);
    const stale = Object.keys(unboundCommands).filter((id) => bound.has(id) || !publicIds.has(id) || !unboundCommands[id]);
    expect(stale).toEqual([]);
  });

  it('has no conflicting bindings on any platform', () => {
    for (const platform of platforms) {
      const km = createKeymap({ bindings: vscodeKeymap, platform });
      const conflicts = km.conflicts().map((c) => `${c.kind} ${c.key}: ${c.bindings.map((b) => b.command).join(', ')}`);
      expect(conflicts, platform).toEqual([]);
    }
  });
});

describe('command palette', () => {
  it('ranks word-start and contiguous matches first', () => {
    expect(fuzzyScore('xyz', 'Edit: Delete Line')).toBe(-1);
    expect(fuzzyScore('del', 'Edit: Delete Line')).toBeGreaterThan(fuzzyScore('del', 'Edit: Indent Line Left'));
    expect(fuzzyScore('dl', 'Edit: Delete Line')).toBeGreaterThan(0);
  });
});
