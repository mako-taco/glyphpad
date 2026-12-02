// Demo documents. The large ones are generated on demand.

const SAMPLE = `// glyphpad M5: mouse and multiple cursors. Double- or triple-click and drag, Alt/Option+click to add
// a cursor, Shift+Alt+drag for a box, drag a selection to move it (Ctrl/Option copies). Keys: Ctrl/Cmd+D,
// Ctrl/Cmd+Shift+L, Shift+Alt+I, Alt+Up/Down, Ctrl/Cmd+/ and F1 for the command palette.
import { EditorState } from 'glyphpad';

interface Point {
\tx: number;
\ty: number;
}

export function distance(a: Point, b: Point): number {
\tconst dx = a.x - b.x;
\tconst dy = a.y - b.y;
\treturn Math.sqrt(dx * dx + dy * dy);
}

const state = EditorState.create({ doc: 'hello, world' });
console.log(state.doc.length); // 12

// Wide characters take two cells:  漢字かなカナ  한국어  全角ＡＢＣ
// Emoji and sequences:             😀 👍🏽 👩‍💻 🇯🇵 🏳️‍🌈
// Combining marks join their base:  é ñ ü  a\u0301 o\u0308 n\u0303
// Control characters get a placeholder cell: [\u0001] [\u007f] [\u200b]
// Tabs expand to tab stops:
\tone\ttwo\tthree
\t\tnested\tcolumns

`;

export function sampleDoc(): string {
  const body: string[] = [SAMPLE];
  for (let i = 1; i <= 200; i++) {
    const pad = ' '.repeat(i % 12);
    body.push(`${pad}const value${i} = compute(${i}, "${'x'.repeat(i % 40)}"); // line ${i}`);
  }
  body.push('', `// A long line: ${'0123456789'.repeat(400)} (end)`);
  return body.join('\n');
}

export function manyLines(n: number): string {
  const parts: string[] = [];
  const body = 'function step(state) { return state.next(); } // filler text';
  for (let i = 0; i < n; i++) parts.push(`${String(i + 1).padStart(7, ' ')}  ${body}`);
  return parts.join('\n');
}

export function longLine(bytes: number): string {
  const chunk = 'the quick brown fox jumps over the lazy dog 0123456789 ';
  return `${chunk.repeat(Math.ceil(bytes / chunk.length)).slice(0, bytes)}\n(end of the long line)`;
}
