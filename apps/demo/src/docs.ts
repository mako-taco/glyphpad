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

/** A JavaScript file of about `bytes` bytes: varied functions, classes, strings and comments (the M7 exit document). */
export function largeScript(bytes: number): string {
  const parts: string[] = ['// Generated JavaScript for the highlighting benchmark (plan §20, M7 exit).', "'use strict';", ''];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const block = [
      `/**`,
      ` * Block ${i}: a class, a function and some data.`,
      ` */`,
      `export class Widget${i} extends Base {`,
      `  #count = ${i};`,
      `  constructor(name = "widget-${i}", options = { size: ${i % 97}, enabled: ${i % 2 === 0} }) {`,
      `    super(name);`,
      `    this.options = options;`,
      `  }`,
      `  get label() { return \`\${this.name} #\${this.#count}\`; }`,
      `  async load(url) {`,
      `    const res = await fetch(url, { method: 'GET' }); // network`,
      `    if (!res.ok) throw new Error('failed: ' + res.status);`,
      `    return res.json();`,
      `  }`,
      `}`,
      ``,
      `function compute${i}(values, factor = ${(i % 13) + 0.5}) {`,
      `  let total = 0;`,
      `  for (const v of values) {`,
      `    if (typeof v !== 'number' || Number.isNaN(v)) continue;`,
      `    total += v * factor >= 0x${(i % 4096).toString(16)} ? v : -v; /* clamp */`,
      `  }`,
      `  return /^[a-z]+\\d*$/i.test(String(total)) ? null : total;`,
      `}`,
      ``,
    ].join('\n');
    parts.push(block);
    size += block.length + 1;
  }
  return parts.join('\n');
}

/** A Python sample, highlighted by a TextMate grammar in the demo. */
export function pythonSample(): string {
  return `"""A small inventory model, highlighted by the TextMate Python grammar."""
from dataclasses import dataclass, field
import re

PATTERN = re.compile(r"^(?P<sku>[A-Z]{3})-(\\d+)$")


@dataclass
class Item:
    sku: str
    price: float = 0.0
    tags: list[str] = field(default_factory=list)

    def matches(self, query: str) -> bool:
        # Case-insensitive match on the SKU or any tag.
        q = query.lower()
        return q in self.sku.lower() or any(q in t for t in self.tags)


def total(items: list[Item], tax: float = 0.2) -> float:
    """Sum of prices, with tax."""
    subtotal = sum(i.price for i in items if i.price > 0)
    return round(subtotal * (1 + tax), 2)


if __name__ == "__main__":
    stock = [Item("ABC-1", 9.5, ["red"]), Item("XYZ-22", 3)]
    print(f"{len(stock)} items, total {total(stock):.2f}\\n")
`;
}
