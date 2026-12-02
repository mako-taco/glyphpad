import { EditorState } from '../../../packages/core/src/index.js';
import { KEYS_VERSION } from '../../../packages/keys/src/index.js';

// Placeholder until M4: the demo has no view yet, only the headless state.
export function createDemoState(doc: string): EditorState {
  return EditorState.create({ doc });
}

export const demoInfo = { keys: KEYS_VERSION };
