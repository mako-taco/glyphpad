// Shared hot-path detection for the mem/* rules.
//
// A function is hot when:
//   - its leading block comment (or that of its declaration / method / property / export) contains `@hot`, or
//   - the rule runs with `{ wholeFile: true }` (hot directories) and the function is not a constructor and
//     not tagged `@cold`.
// Functions nested in a hot function are hot too; functions nested in a `@cold` function are cold
// unless tagged `@hot`. Module top level and class field initializers are cold.
//
// Code is exempt when it sits inside `if (__DEV__) { ... }` or `if (__BENCH__) { ... }`, inside a `throw` argument (error paths are not
// hot), or on a line carrying (or directly below) an allow-list comment `// mem-allow: <reason>`.

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const ALLOW_RE = /^\s*mem-allow:\s*\S/;

/** @param {import('oxlint').SourceCode} sourceCode */
function taggedComments(sourceCode, node) {
  /** @type {any} */
  let target = node;
  const out = [];
  for (let depth = 0; target && depth < 4; depth++) {
    for (const c of sourceCode.getCommentsBefore(target)) out.push(c);
    const parent = target.parent;
    if (!parent) break;
    if (
      parent.type === 'MethodDefinition' ||
      parent.type === 'Property' ||
      parent.type === 'PropertyDefinition' ||
      parent.type === 'VariableDeclarator' ||
      parent.type === 'VariableDeclaration' ||
      parent.type === 'ExportNamedDeclaration' ||
      parent.type === 'ExportDefaultDeclaration' ||
      parent.type === 'TSDeclareFunction'
    ) {
      target = parent;
    } else {
      break;
    }
  }
  return out;
}

function hasTag(comments, tag) {
  const re = new RegExp(`@${tag}\\b`);
  for (const c of comments) if (c.type === 'Block' && re.test(c.value)) return true;
  return false;
}

function isConstructor(node) {
  return node.parent && node.parent.type === 'MethodDefinition' && node.parent.kind === 'constructor';
}

/**
 * Creates a tracker that reports whether the node currently being visited is in hot code.
 * @param {import('oxlint').Rule.RuleContext} context
 */
export function createHotTracker(context) {
  const options = context.options[0] ?? {};
  const wholeFile = options.wholeFile === true;
  const sourceCode = context.sourceCode;
  /** @type {{ hot: boolean, node: any }[]} */
  const stack = [];
  /** @type {Set<number> | null} */
  let allowLines = null;

  function getAllowLines() {
    if (allowLines) return allowLines;
    allowLines = new Set();
    for (const c of sourceCode.getAllComments()) {
      if (c.type === 'Line' && ALLOW_RE.test(c.value)) {
        allowLines.add(c.loc.start.line);
        allowLines.add(c.loc.start.line + 1);
      }
    }
    return allowLines;
  }

  function enter(node) {
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const comments = taggedComments(sourceCode, node);
    let hot;
    let cold = false;
    if (hasTag(comments, 'cold')) cold = true;
    else if (hasTag(comments, 'hot') || (parent && parent.hot)) hot = true;
    else if (parent && parent.cold) cold = true;
    else hot = wholeFile && !isConstructor(node);
    if (cold) hot = false;
    stack.push({ hot, cold: cold || (!hot && parent !== null && parent.cold), node });
  }

  function exit() {
    stack.pop();
  }

  /** True when the node is in hot code and not exempt. */
  function isHot(node) {
    if (stack.length === 0 || !stack[stack.length - 1].hot) return false;
    return !isExempt(node);
  }

  /** True when the function node itself is created inside hot code (a closure allocation). */
  function isCreatedInHotCode(node) {
    // The tracker entry for `node` is on top of the stack; the enclosing context is below it.
    if (stack.length < 2 || !stack[stack.length - 2].hot) return false;
    return !isExempt(node);
  }

  function isExempt(node) {
    if (getAllowLines().has(node.loc.start.line)) return true;
    // Walk up to the enclosing function (for a function node: the one enclosing it).
    /** @type {any} */
    let n = node;
    for (;;) {
      const p = n.parent;
      if (!p) return false;
      if (p.type === 'ThrowStatement') return true;
      if (p.type === 'IfStatement' && p.consequent === n && isDevTest(p.test)) return true;
      if (p.type === 'LogicalExpression' && p.operator === '&&' && p.right === n && isDevTest(p.left)) return true;
      if (FUNCTION_TYPES.has(p.type)) return false;
      n = p;
    }
  }

  const listeners = {};
  for (const t of FUNCTION_TYPES) {
    listeners[t] = enter;
    listeners[`${t}:exit`] = exit;
  }
  return { listeners, isHot, isCreatedInHotCode };
}

function isDevTest(test) {
  if (!test) return false;
  if (test.type === 'Identifier' && (test.name === '__DEV__' || test.name === '__BENCH__')) return true;
  if (test.type === 'LogicalExpression' && test.operator === '&&') return isDevTest(test.left);
  return false;
}

/** Merges rule listeners so several handlers can share one selector. */
export function mergeListeners(...all) {
  const out = {};
  for (const l of all) {
    for (const key of Object.keys(l)) {
      const prev = out[key];
      const fn = l[key];
      out[key] = prev
        ? (node) => {
            prev(node);
            fn(node);
          }
        : fn;
    }
  }
  return out;
}
