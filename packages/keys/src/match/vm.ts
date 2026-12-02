// keys/src/match/** is a hot directory: mem/no-hot-alloc applies to every function here.

/** Where when-clauses read context values. `get` must not allocate (return stored values). */
export interface ContextSource {
  get(name: string): unknown;
}

export const OP_KEY = 1;
export const OP_TRUE = 2;
export const OP_FALSE = 3;
export const OP_NOT = 4;
export const OP_AND = 5;
export const OP_OR = 6;
/** `OP_CMP cmp nameIdx constIdx` */
export const OP_CMP = 7;
/** `OP_IN negate nameIdx nameIdx` */
export const OP_IN = 8;

export const CMP_EQ = 0;
export const CMP_NE = 1;
export const CMP_LT = 2;
export const CMP_LE = 3;
export const CMP_GT = 4;
export const CMP_GE = 5;
export const CMP_RE = 6;

/** Compiled when-clauses of a keymap: one bytecode array, with interned names and constants. */
export class WhenProgram {
  code = new Int32Array(0);
  readonly names: string[] = [];
  readonly strs: string[] = [];
  readonly nums: number[] = [];
  readonly res: RegExp[] = [];
}

const stack = new Uint8Array(64);

function compare(p: WhenProgram, cmp: number, v: unknown, ci: number): boolean {
  if (cmp === CMP_RE) return typeof v === 'string' && p.res[ci]!.test(v);
  if (cmp <= CMP_NE) {
    const s = p.strs[ci]!;
    const eq = typeof v === 'string' ? v === s : typeof v === 'number' ? v === p.nums[ci] : typeof v === 'boolean' ? s === (v ? 'true' : 'false') : false;
    return eq === (cmp === CMP_EQ);
  }
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN;
  const c = p.nums[ci]!;
  return cmp === CMP_LT ? n < c : cmp === CMP_LE ? n <= c : cmp === CMP_GT ? n > c : n >= c;
}

function contains(v: unknown, list: unknown): boolean {
  if (typeof v !== 'string' || list === null || typeof list !== 'object') return false;
  return Array.isArray(list) ? list.includes(v) : Object.prototype.hasOwnProperty.call(list, v);
}

/** Runs the clause in `code[start, end)`; an empty range is true. Undeclared names read as false. */
export function evalWhen(p: WhenProgram, start: number, end: number, ctx: ContextSource | null): boolean {
  if (start === end) return true;
  const c = p.code;
  const names = p.names;
  let sp = 0;
  let pc = start;
  while (pc < end) {
    const op = c[pc]!;
    if (op === OP_KEY) {
      stack[sp++] = ctx !== null && ctx.get(names[c[pc + 1]!]!) ? 1 : 0;
      pc += 2;
    } else if (op === OP_CMP) {
      stack[sp++] = ctx !== null && compare(p, c[pc + 1]!, ctx.get(names[c[pc + 2]!]!), c[pc + 3]!) ? 1 : 0;
      pc += 4;
    } else if (op === OP_IN) {
      const r = ctx !== null && contains(ctx.get(names[c[pc + 2]!]!), ctx.get(names[c[pc + 3]!]!));
      stack[sp++] = r !== (c[pc + 1] === 1) ? 1 : 0;
      pc += 4;
    } else if (op === OP_NOT) {
      stack[sp - 1] = stack[sp - 1]! ^ 1;
      pc++;
    } else if (op === OP_AND) {
      sp--;
      stack[sp - 1] = stack[sp - 1]! & stack[sp]!;
      pc++;
    } else if (op === OP_OR) {
      sp--;
      stack[sp - 1] = stack[sp - 1]! | stack[sp]!;
      pc++;
    } else {
      stack[sp++] = op === OP_TRUE ? 1 : 0;
      pc++;
    }
  }
  return stack[0] === 1;
}
