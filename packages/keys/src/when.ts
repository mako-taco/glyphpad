import {
  CMP_EQ, CMP_GE, CMP_GT, CMP_LE, CMP_LT, CMP_NE, CMP_RE,
  OP_AND, OP_CMP, OP_FALSE, OP_IN, OP_KEY, OP_NOT, OP_OR, OP_TRUE, type WhenProgram,
} from './match/vm.js';

// When-clause compiler (VS Code syntax): `&&`, `||`, `!`, `==`, `!=`, `<`, `<=`, `>`, `>=`,
// `=~ /re/flags`, `in`, `not in` and parentheses, compiled into stack bytecode. No eval: CSP-safe.

const CMPS: Record<string, number> = { '==': CMP_EQ, '===': CMP_EQ, '!=': CMP_NE, '!==': CMP_NE, '<': CMP_LT, '<=': CMP_LE, '>': CMP_GT, '>=': CMP_GE };
const TOKEN = /\s*(&&|\|\||===?|!==?|<=|>=|=~|[!()<>]|'[^']*'|"[^"]*"|[^\s!()&|=<>~'"]+)/y;

export class WhenError extends Error {}

/** Tokenizes `src`; a regex literal is read whole after `=~`. Cold. */
function tokenize(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    if (out[out.length - 1] === '=~') {
      const m = /^\s*\/((?:\\.|[^/\\])*)\/([a-z]*)/.exec(src.slice(i));
      if (!m) throw new WhenError(`expected /regex/ at ${i} in "${src}"`);
      out.push(`/${m[1]}/${m[2]}`);
      i += m[0].length;
      continue;
    }
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) throw new WhenError(`unexpected "${src[i]}" at ${i} in "${src}"`);
    out.push(m[1]!);
    i = TOKEN.lastIndex;
  }
  return out;
}

function intern(list: string[], s: string): number {
  const i = list.indexOf(s);
  return i >= 0 ? i : list.push(s) - 1;
}

function unquote(t: string): string {
  return (t[0] === "'" || t[0] === '"') && t.length >= 2 ? t.slice(1, -1) : t;
}

/** Compiles one when-clause and appends its bytecode to `out`. Cold. */
export function compileWhen(src: string, p: WhenProgram, out: number[]): void {
  const toks = tokenize(src);
  let i = 0;
  const peek = () => toks[i];
  const fail = (what: string): never => {
    throw new WhenError(`${what} at token ${i} in "${src}"`);
  };
  const constant = (t: string): number => {
    const s = unquote(t);
    const k = p.strs.indexOf(s);
    if (k >= 0) return k;
    p.nums.push(s.trim() === '' ? Number.NaN : Number(s));
    return p.strs.push(s) - 1;
  };
  const primary = (): void => {
    const t = toks[i++];
    if (t === undefined) fail('unexpected end');
    if (t === '(') {
      or();
      if (toks[i++] !== ')') fail('expected )');
      return;
    }
    if (t === 'true' || t === 'false') {
      out.push(t === 'true' ? OP_TRUE : OP_FALSE);
      return;
    }
    if (/^[!()&|=<>~]/.test(t!)) fail(`unexpected "${t}"`);
    const name = intern(p.names, t!);
    const op = peek();
    if (op !== undefined && CMPS[op] !== undefined) {
      i++;
      const v = toks[i++];
      if (v === undefined) fail('expected a value');
      out.push(OP_CMP, CMPS[op]!, name, constant(v!));
    } else if (op === '=~') {
      i++;
      const re = toks[i++]!;
      const slash = re.lastIndexOf('/');
      p.res.push(new RegExp(re.slice(1, slash), re.slice(slash + 1).replace('g', '').replace('y', '')));
      out.push(OP_CMP, CMP_RE, name, p.res.length - 1);
    } else if (op === 'in' || (op === 'not' && toks[i + 1] === 'in')) {
      i += op === 'in' ? 1 : 2;
      const list = toks[i++];
      if (list === undefined) fail('expected a key after in');
      out.push(OP_IN, op === 'in' ? 0 : 1, name, intern(p.names, list!));
    } else out.push(OP_KEY, name);
  };
  const not = (): void => {
    if (peek() === '!') {
      i++;
      not();
      out.push(OP_NOT);
    } else primary();
  };
  const and = (): void => {
    not();
    while (peek() === '&&') {
      i++;
      not();
      out.push(OP_AND);
    }
  };
  const or = (): void => {
    and();
    while (peek() === '||') {
      i++;
      and();
      out.push(OP_OR);
    }
  };
  if (toks.length === 0) return;
  or();
  if (i < toks.length) fail(`unexpected "${toks[i]}"`);
}

/** Names a clause reads, for validation against declared context keys. Cold. */
export function whenNames(src: string): string[] {
  return tokenize(src).filter((t, i, all) => /^[\w.:-]+$/.test(t) && !/^(true|false|in|not)$/.test(t) && !CMPS[all[i - 1] ?? ''] && all[i - 1] !== '=~');
}
