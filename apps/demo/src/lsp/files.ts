// What the demo's TypeScript language server knows besides the open document: declarations for
// the names the sample document uses without defining them, so its diagnostics are the real ones.

export const SAMPLE_URI = 'file:///demo/sample.ts';
export const SCRIPT_URI = 'file:///demo/script.js';

const GLYPHPAD_DTS = `// Declarations the sample document's imports resolve to (a sketch of glyphpad's API).
declare module 'glyphpad' {
  export interface EditorStateConfig {
    /** The initial document text. */
    readonly doc?: string;
  }

  /** An immutable editor state: the document, the selection and the extensions' values. */
  export class EditorState {
    /** Creates a state from a document and extensions. */
    static create(config?: EditorStateConfig): EditorState;
    /** The document. */
    readonly doc: TextBuffer;
  }

  /** The document text, a piece tree of chunks. */
  export interface TextBuffer {
    /** Length in UTF-16 code units. */
    readonly length: number;
    readonly lineCount: number;
    sliceString(from: number, to?: number): string;
  }
}

/** Computes a sample value from a number and a label. */
declare function compute(n: number, label: string): number;
`;

const SCRIPT_DTS = `// The base class every widget in the generated 10 MB script extends.
declare class Base {
  constructor(name: string);
  /** The widget's name. */
  readonly name: string;
}
`;

/** Extra files by URI, sent to the server with \`initialize\`. */
export const serverFiles: Record<string, string> = { 'file:///demo/glyphpad.d.ts': GLYPHPAD_DTS, 'file:///demo/script-env.d.ts': SCRIPT_DTS };
