import { createHotTracker, mergeListeners } from '../lib/hot-scope.js';

// MEM-7: allocating convenience APIs are cold-path only.

const DEFAULT_METHODS = ['lineAt', 'line', 'selectionToJSON', 'iterRange', 'sliceString', 'toJSON'];
const DEFAULT_PROPERTIES = ['ranges'];
const DEFAULT_OBJECTS = ['Decoration'];

/** @type {import('oxlint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow cold-path convenience APIs in hot code (plan §3.5 MEM-7).' },
    schema: [
      {
        type: 'object',
        properties: {
          wholeFile: { type: 'boolean' },
          methods: { type: 'array', items: { type: 'string' } },
          properties: { type: 'array', items: { type: 'string' } },
          objects: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      cold: 'MEM-7: `{{name}}` is a cold-path convenience that allocates. Use the primitive API ({{hint}}) or justify with `// mem-allow: <reason>`.',
    },
  },
  create(context) {
    const options = context.options[0] ?? {};
    const methods = new Set(options.methods ?? DEFAULT_METHODS);
    const properties = new Set(options.properties ?? DEFAULT_PROPERTIES);
    const objects = new Set(options.objects ?? DEFAULT_OBJECTS);
    const tracker = createHotTracker(context);
    const hints = {
      lineAt: 'lineNumberAt / lineStart / lineEnd',
      line: 'lineStart / lineEnd / lineLength',
      selectionToJSON: 'view.selection accessors',
      ranges: 'anchor(i) / head(i)',
      iterRange: 'forEachChunk with a hoisted callback',
      sliceString: 'charCodeAt / forEachChunk',
      toJSON: 'primitive accessors',
    };
    const report = (node, name) =>
      context.report({ node, messageId: 'cold', data: { name, hint: hints[name] ?? 'numeric builders' } });

    return mergeListeners(tracker.listeners, {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return;
        const name = callee.property.name;
        if (callee.object.type === 'Identifier' && objects.has(callee.object.name)) {
          if (tracker.isHot(node)) report(node, `${callee.object.name}.${name}`);
          return;
        }
        if (methods.has(name) && tracker.isHot(node)) report(node, name);
      },
      MemberExpression(node) {
        if (node.computed || node.property.type !== 'Identifier') return;
        if (node.parent.type === 'CallExpression' && node.parent.callee === node) return;
        if (properties.has(node.property.name) && tracker.isHot(node)) report(node, node.property.name);
      },
    });
  },
};
