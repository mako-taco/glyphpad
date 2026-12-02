// MEM-5: values passed to plugins are typed deeply read-only.
//
// Applies to interfaces and type aliases whose doc comment carries `@pluginSurface` or `@borrowed`.
// Syntactic check (no type information): every property and index signature is `readonly`, and no
// mutable container type (T[], Array<T>, a raw typed array, Map, Set) appears in property types,
// method return types or callback parameter types. The `IsDeepReadonly` type tests in core back this
// up semantically.

const MUTABLE_REFERENCES = new Map([
  ['Array', 'ReadonlyArray'],
  ['Map', 'ReadonlyMap'],
  ['Set', 'ReadonlySet'],
  ['Int8Array', 'ReadonlyInt8Array'],
  ['Uint8Array', 'ReadonlyUint8Array'],
  ['Uint8ClampedArray', 'ReadonlyUint8ClampedArray'],
  ['Int16Array', 'ReadonlyInt16Array'],
  ['Uint16Array', 'ReadonlyUint16Array'],
  ['Int32Array', 'ReadonlyInt32Array'],
  ['Uint32Array', 'ReadonlyUint32Array'],
  ['Float32Array', 'ReadonlyFloat32Array'],
  ['Float64Array', 'ReadonlyFloat64Array'],
]);

function isSurface(sourceCode, node) {
  let target = node;
  if (node.parent && (node.parent.type === 'ExportNamedDeclaration' || node.parent.type === 'ExportDefaultDeclaration')) {
    target = node.parent;
  }
  for (const c of sourceCode.getCommentsBefore(target)) {
    if (c.type === 'Block' && /@(pluginSurface|borrowed)\b/.test(c.value)) return true;
  }
  return false;
}

/** @type {import('oxlint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: { description: 'Plugin-facing types must be deeply readonly (plan §3.5 MEM-5).' },
    schema: [],
    messages: {
      property: 'MEM-5: property `{{name}}` of a plugin-facing type must be `readonly`.',
      index: 'MEM-5: index signatures of plugin-facing types must be `readonly`.',
      arrayType: 'MEM-5: use `readonly T[]` or `ReadonlyArray<T>` in plugin-facing types.',
      reference: 'MEM-5: use `{{replacement}}` instead of `{{name}}` in plugin-facing types.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    function checkType(node) {
      if (!node) return;
      switch (node.type) {
        case 'TSTypeAnnotation':
          checkType(node.typeAnnotation);
          return;
        case 'TSArrayType': {
          const parent = node.parent;
          const isReadonly = parent && parent.type === 'TSTypeOperator' && parent.operator === 'readonly';
          if (!isReadonly) context.report({ node, messageId: 'arrayType' });
          checkType(node.elementType);
          return;
        }
        case 'TSTypeOperator':
          checkType(node.typeAnnotation);
          return;
        case 'TSTypeReference': {
          const name = node.typeName.type === 'Identifier' ? node.typeName.name : null;
          if (name === 'Readonly' || name === 'ReadonlyArray' || name === 'DeepReadonly') return;
          if (name && MUTABLE_REFERENCES.has(name)) {
            context.report({ node, messageId: 'reference', data: { name, replacement: MUTABLE_REFERENCES.get(name) } });
          }
          const args = node.typeArguments ?? node.typeParameters;
          if (args) for (const p of args.params) checkType(p);
          return;
        }
        case 'TSUnionType':
        case 'TSIntersectionType':
          for (const t of node.types) checkType(t);
          return;
        case 'TSTupleType':
          for (const t of node.elementTypes) checkType(t);
          return;
        case 'TSTypeLiteral':
          checkMembers(node.members);
          return;
        case 'TSFunctionType':
          for (const p of node.params) checkType(p.typeAnnotation);
          checkType(node.returnType);
          return;
        default:
          return;
      }
    }

    function checkMembers(members) {
      for (const m of members) {
        if (m.type === 'TSPropertySignature') {
          if (!m.readonly) {
            const name = m.key.type === 'Identifier' ? m.key.name : sourceCode.getText(m.key);
            context.report({ node: m, messageId: 'property', data: { name } });
          }
          checkType(m.typeAnnotation);
        } else if (m.type === 'TSIndexSignature') {
          if (!m.readonly) context.report({ node: m, messageId: 'index' });
          checkType(m.typeAnnotation);
        } else if (m.type === 'TSMethodSignature') {
          checkType(m.returnType);
          for (const p of m.params) checkType(p.typeAnnotation);
        }
      }
    }

    return {
      TSInterfaceDeclaration(node) {
        if (isSurface(sourceCode, node)) checkMembers(node.body.body);
      },
      TSTypeAliasDeclaration(node) {
        if (isSurface(sourceCode, node)) checkType(node.typeAnnotation);
      },
    };
  },
};
