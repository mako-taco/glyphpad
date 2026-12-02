import { createHotTracker, mergeListeners } from '../lib/hot-scope.js';

// MEM-2: hot paths contain no object or array literals, closures, spread or rest, bind, template or
// concatenated strings, iterators, `new`, or allocating array/string methods. They don't throw
// either: an error is built by a @cold function, because optimized code that inlines a function
// with a `throw new Error(`…`)` was measured allocating on every call, though nothing was thrown.

const ALLOCATING_METHODS = new Set([
  'bind',
  'map',
  'filter',
  'slice',
  'concat',
  'flatMap',
  'flat',
  'subarray',
  'split',
  'join',
  'substring',
  'substr',
  'padStart',
  'padEnd',
  'repeat',
  'toLowerCase',
  'toUpperCase',
  'trim',
  'replace',
  'replaceAll',
  'fromCharCode',
  'fromCodePoint',
  'toFixed',
  'entries',
  'keys',
  'values',
]);

const STATIC_ALLOCATORS = new Set(['Array.from', 'Array.of', 'Object.keys', 'Object.values', 'Object.entries', 'Object.assign', 'JSON.stringify', 'JSON.parse', 'String']);

function isStringy(node) {
  return (node.type === 'Literal' && typeof node.value === 'string') || node.type === 'TemplateLiteral';
}

function memberName(callee) {
  if (callee.type !== 'MemberExpression' || callee.computed) return null;
  return callee.property.type === 'Identifier' ? callee.property.name : null;
}

/** @type {import('oxlint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow allocation in hot code (plan §3.5 MEM-2).' },
    schema: [
      {
        type: 'object',
        properties: { wholeFile: { type: 'boolean' } },
        additionalProperties: false,
      },
    ],
    messages: {
      alloc: 'MEM-2: {{what}} allocates in hot code. Hoist it, use a reused instance, or justify with `// mem-allow: <reason>`.',
      hotThrow: 'MEM-2: `throw` in hot code. Call a @cold function that builds and throws the error (`return outOfRange(n)`).',
    },
  },
  create(context) {
    const tracker = createHotTracker(context);
    const report = (node, what) => context.report({ node, messageId: 'alloc', data: { what } });
    const check = (what) => (node) => {
      if (tracker.isHot(node)) report(node, what);
    };
    const closure = (node) => {
      if (tracker.isCreatedInHotCode(node)) report(node, 'A closure');
    };
    return mergeListeners(tracker.listeners, {
      ObjectExpression: check('An object literal'),
      ArrayExpression: check('An array literal'),
      SpreadElement: check('Spread'),
      RestElement: check('A rest element'),
      NewExpression: check('`new`'),
      ForOfStatement: check('`for…of` (iterator)'),
      ForInStatement: check('`for…in`'),
      YieldExpression: check('A generator'),
      TaggedTemplateExpression: check('A tagged template'),
      ThrowStatement(node) {
        if (tracker.isHot(node)) context.report({ node, messageId: 'hotThrow' });
      },
      TemplateLiteral(node) {
        if (node.parent.type === 'TaggedTemplateExpression') return;
        if (node.expressions.length > 0 && tracker.isHot(node)) report(node, 'A template string');
      },
      BinaryExpression(node) {
        if (node.operator === '+' && (isStringy(node.left) || isStringy(node.right)) && tracker.isHot(node)) {
          report(node, 'String concatenation');
        }
      },
      AssignmentExpression(node) {
        if (node.operator === '+=' && isStringy(node.right) && tracker.isHot(node)) report(node, 'String concatenation');
      },
      CallExpression(node) {
        const name = memberName(node.callee);
        if (name && ALLOCATING_METHODS.has(name) && tracker.isHot(node)) {
          report(node, `\`.${name}()\``);
          return;
        }
        if (node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && name) {
          const full = `${node.callee.object.name}.${name}`;
          if (STATIC_ALLOCATORS.has(full) && tracker.isHot(node)) report(node, `\`${full}()\``);
        } else if (node.callee.type === 'Identifier' && STATIC_ALLOCATORS.has(node.callee.name) && tracker.isHot(node)) {
          report(node, `\`${node.callee.name}()\``);
        }
      },
      ArrowFunctionExpression: closure,
      FunctionExpression: closure,
      FunctionDeclaration: closure,
    });
  },
};
